import { Hono } from 'hono';
import type { Context } from 'hono';
import { formatQuantity, todayISO } from '../shared/calc';
import { csvCell } from '../shared/csv';
import { invoiceTemplateXlsxSpec, invoiceXlsxSpec } from '../shared/invoice-xlsx';
import type { Settings } from '../shared/types';
import { createStyledXlsx, createXlsx } from '../shared/xlsx';
import type { XlsxCell } from '../shared/xlsx';
import {
  MAX_ITEM_NAME,
  MAX_ITEM_UNIT,
  MAX_UNIT_PRICE,
  TAX_RATES,
  HttpError,
  flag,
  int,
  isValidRegistrationNo,
  itemTaxCategory,
  normalizeCustomer,
  normalizeCustomerPatch,
  normalizeInvoice,
  normalizeItemPatch,
  normalizeRegistrationNo,
  str,
} from '../shared/validate';
import { renderInvoiceHtml } from '../server/template';
import { verifyAccess } from './auth';
import type { Env } from './env';
import { gate, clearSessionCookie, clientIp, sessionCookie, sessionIdentity } from './gate';
import {
  approveUser,
  clearFailures,
  recordSignupAttempt,
  signupAllowed,
  createFirstAdmin,
  createUser,
  findUser,  listUsers,
  normalizeEmail,
  passwordProblem,
  purgeUser,
  recordFailure,
  safeEqual,
  tooManyAttempts,
  updatePassword,
  userById,
  userCount,
  verifyPassword,
  type UserRole,
  type UserRow,
  type UserStatus,
} from './users';
import { PdfUnavailableError, renderPdf } from './pdf';
import { acquirePdfSlot, recordPdfRender, retryAfterSeconds } from './pdf-guard';
import * as repo from './repo';

/** 無料枠の CPU 10ms を守るため、アップロード画像は 200KB まで。 */
const MAX_IMAGE_BYTES = 200 * 1024;
/** 請求書1件の JSON は 1MB もあれば十分。12MB のパースは CPU 制限に触れる。 */
const MAX_BODY_BYTES = 1024 * 1024;

function safeFileName(value: string): string {
  const sliced = value.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 80);
  // サロゲートペアの途中で切ると、ヘッダの encodeURIComponent が URIError を投げる。
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

/**
 * Content-Disposition の `filename=` に置ける ASCII だけの名前。
 * ヘッダ値は ASCII しか置けないので、日本語の請求書番号などをそのまま入れると
 * 応答を作る時点で例外になり 500 になる。日本語の名前は `filename*`（UTF-8）で送る。
 */
function asciiFileName(value: string): string {
  return safeFileName(value).replace(/[^\x20-\x7e]/g, '_') || 'invoice';
}

/** ブラウザの通常のフォーム送信で来たか（パスワード保存を促すため、こちらは303で返す）。 */
function isFormPost(c: Context<{ Bindings: Env }>): boolean {
  return (c.req.header('content-type') ?? '').includes('application/x-www-form-urlencoded');
}

/** JSON でも通常のフォーム送信でも受け取れる。 */
async function readBody(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown>> {
  if (isFormPost(c)) return Object.fromEntries(new URLSearchParams(await readLimitedText(c)));
  return readJson(c);
}

/**
 * 本文をサイズ上限付きで読む（issue #47）。
 *
 * `await c.req.text()` は全文をメモリに載せてから長さを見るので、巨大な本文を投げられると
 * パースとメモリ確保で CPU/メモリを消費する。`content-length` が分かるなら読まずに断り、
 * 分からない（chunked など）場合はストリームを読みながら累計で判定し、超えたら打ち切る。
 */
async function readLimitedText(c: Context<{ Bindings: Env }>): Promise<string> {
  const declared = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'リクエストが大きすぎます');
  }

  const body = c.req.raw.body;
  if (!body) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new HttpError(413, 'リクエストが大きすぎます');
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

async function readJson(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown>> {
  const text = await readLimitedText(c);
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return (parsed ?? {}) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'JSONを解釈できませんでした');
  }
}

interface ParsedImage {
  ext: 'png' | 'jpg';
  bytes: Uint8Array;
}

/** data URL のマジックバイトを検証して画像として受け取る。 */
function parseImageDataUrl(dataUrl: string): ParsedImage {
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new HttpError(400, '画像はPNGまたはJPEGを指定してください');

  let binary: string;
  try {
    binary = atob(match[2] ?? '');
  } catch {
    // base64 として壊れている（例: `===`）。500 にせず入力エラーとして返す。
    throw new HttpError(400, '画像データを読み取れませんでした');
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);

  if (bytes.length > MAX_IMAGE_BYTES) throw new HttpError(400, '画像は200KB以下にしてください');

  const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!isPng && !isJpeg) throw new HttpError(400, '画像データを読み取れませんでした');

  return { ext: isPng ? 'png' : 'jpg', bytes };
}

function imageKey(owner: number, name: string): string {
  return `image/${owner}/${name}`;
}

function contentTypeOf(name: string): string {
  return name.endsWith('.png') ? 'image/png' : 'image/jpeg';
}

function base64Of(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x2000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

async function imageDataUrl(env: Env, owner: number, name: string): Promise<string | null> {
  const bytes = (await env.ASSETS_KV.get(imageKey(owner, name), 'arrayBuffer')) as ArrayBuffer | null;
  if (!bytes) return null;
  return `data:${contentTypeOf(name)};base64,${base64Of(new Uint8Array(bytes))}`;
}

function fontBase(env: Env): string {
  const base = (env.FONT_BASE ?? '').replace(/\/$/, '');
  return base || '';
}

export const app = new Hono<{ Bindings: Env }>();

// 入口のパスワード（または Access）を最初に通す。
app.use('*', gate);

/**
 * クロスサイト由来の状態変更を弾く（issue #14）。
 * ブラウザは same-origin の POST/PUT/DELETE に Origin を付けるので、一致で判定できる。
 * Origin / Sec-Fetch-Site を送らないクライアント（curl など）は従来どおり通す。
 */
app.use('*', async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();

  const site = c.req.header('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') {
    return c.json({ error: 'クロスサイトからのリクエストは許可されていません' }, 403);
  }
  const origin = c.req.header('origin');
  if (origin && origin !== new URL(c.req.url).origin) {
    return c.json({ error: 'クロスサイトからのリクエストは許可されていません' }, 403);
  }
  await next();
});

app.use('/api/*', async (c, next) => {
  const result = await verifyAccess(c.req.raw, c.env);
  if (!result.ok) return c.json({ error: 'ログインが必要です' }, 401);
  if (c.req.path.startsWith('/api/auth/')) return next();

  // Access で未登録のメールは、勝手に誰かのデータへ通さず 403 で止める。
  const access = await accessIdentity(c);
  if (access.kind === 'unregistered') {
    return c.json(
      {
        error: `このメールアドレス（${access.email}）は登録されていません。管理者に追加を依頼してください。`,
      },
      403,
    );
  }

  // 未ログイン（または削除済みユーザーのセッション）のまま各ルートの DB アクセスに進ませない。
  const account = await accountIdentity(c);
  if (!account) return c.json({ error: 'ログインが必要です' }, 401);
  if (account.status !== 'active') {
    return c.json({ error: '管理者の承認待ちです。承認されるまでお待ちください。' }, 403);
  }
  await next();
});

app.get('/api/settings', async (c) => {
  const owner = await accountUserId(c);
  if (!owner) return c.json({ error: 'ログインが必要です' }, 401);
  return c.json(await repo.getSettings(c.env.DB, owner));
});

// ---- 認証（未ログインでも通す） ----

app.get('/api/auth/status', async (c) => {
  const users = await userCount(c.env.DB);
  const account = await accountIdentity(c);
  let email: string | null = null;
  let role: UserRole | null = null;
  let status: UserStatus | null = null;
  if (account) {
    const row = await c.env.DB
      .prepare('SELECT email, role, status FROM users WHERE id = ?')
      .bind(account.id)
      .first<{ email: string; role: UserRole; status: UserStatus }>();
    email = row?.email ?? null;
    role = row?.role ?? null;
    status = row?.status ?? null;
  }
  const accessOn = Boolean(c.env.TEAM_DOMAIN && c.env.POLICY_AUD);
  return c.json({ hasUser: users > 0, signedIn: Boolean(email), email, role, status, access: accessOn });
});

app.post('/api/auth/login', async (c) => {
  const formPost = isFormPost(c);
  const fail = (status: 400 | 401 | 429, message: string) =>
    formPost ? c.redirect('/?auth=login-failed', 303) : c.json({ error: message }, status);

  if (!c.env.PASSWORD_PEPPER) return fail(400, 'パスワード認証が無効です');
  const body = await readBody(c);
  const email = str(body.email, 200).trim();
  // IME が日本語のままだと全角英数が入るので、NFKC で半角に揃えてから照合する。
  const password = str(body.password, 200).normalize('NFKC');
  if (!email || !password) return fail(400, 'メールアドレスとパスワードを入力してください');

  // 失敗回数は「メール + IP」で数える（issue #120）。
  // メール単体だと、第三者が任意のメールで失敗を積むだけで本人を締め出せる。
  const ip = clientIp(c);
  if (await tooManyAttempts(c.env.DB, email, ip)) {
    return fail(429, '失敗が続いています。15分ほど待ってからお試しください。');
  }
  const user = await findUser(c.env.DB, email);
  const valid = user ? await verifyPassword(c.env.PASSWORD_PEPPER, user.password_hash, password) : false;
  if (!user || !valid) {
    await recordFailure(c.env.DB, email, ip);
    return fail(401, 'メールアドレスまたはパスワードが違います');
  }
  await clearFailures(c.env.DB, email, ip);
  c.header('Set-Cookie', await sessionCookie(c, user.id, user.session_version ?? 1));
  if (formPost) return c.redirect('/', 303);
  return c.json({ ok: true, email: user.email });
});

app.post('/api/auth/signup', async (c) => {
  const formPost = isFormPost(c);
  const fail = (status: 400 | 403 | 409 | 429, code: string, message: string) =>
    formPost ? c.redirect(`/?auth=${code}`, 303) : c.json({ error: message }, status);

  if (!c.env.PASSWORD_PEPPER) return fail(400, 'signup-error', 'パスワード認証が無効です');
  const body = await readBody(c);
  const email = str(body.email, 200).trim();
  const password = str(body.password, 200).normalize('NFKC');
  const token = str(body.token, 200);

  // 未認証で pending を無限に作られないようにする（issue #122）。
  // 入力の形式エラーより前に数えると、誤入力の連投でも枠を食うので、ここで判定する。
  const ip = clientIp(c);
  if (!(await signupAllowed(c.env.DB, ip))) {
    return fail(429, 'signup-limit', '登録の受け付けが混み合っています。しばらく待ってからお試しください。');
  }

  if (!email.includes('@')) return fail(400, 'signup-email', 'メールアドレスを確認してください');
  const problem = passwordProblem(password, email);
  if (problem) return fail(400, 'signup-weak', problem);
  if (await findUser(c.env.DB, email)) {
    return fail(409, 'signup-exists', 'このメールアドレスは登録済みです。サインインしてください。');
  }

  // トークンは「最初の管理者」専用。users が空のときだけ、DB 側の原子判定で1人だけ作る。
  const hasSetupToken = Boolean(c.env.SETUP_TOKEN) && safeEqual(token, c.env.SETUP_TOKEN ?? '');
  if (hasSetupToken) {
    const id = await createFirstAdmin(c.env.DB, c.env.PASSWORD_PEPPER, email, password);
    if (id === null) {
      return fail(403, 'signup-token', '初回設定は完了しています。サインインしてください。');
    }
    c.header('Set-Cookie', await sessionCookie(c, id, await sessionVersion(c.env.DB, id)));
    if (formPost) return c.redirect('/', 303);
    return c.json({ ok: true, email, role: 'admin', status: 'active' }, 201);
  }
  if ((await userCount(c.env.DB)) === 0) {
    return fail(403, 'signup-token', '最初の登録には初期設定用のトークンが必要です');
  }

  // トークンなし = 一般ユーザー（管理者の承認待ち）
  await recordSignupAttempt(c.env.DB, ip);
  const id = await createUser(c.env.DB, c.env.PASSWORD_PEPPER, email, password, 'user', 'pending');
  c.header('Set-Cookie', await sessionCookie(c, id, await sessionVersion(c.env.DB, id)));
  if (formPost) return c.redirect('/', 303);
  return c.json({ ok: true, email, role: 'user', status: 'pending' }, 201);
});

app.post('/api/auth/logout', async (c) => {
  c.header('Set-Cookie', clearSessionCookie());
  return c.json({ ok: true });
});

/**
 * ログイン中のユーザー。
 *
 * 優先順位は「Cookie セッション → Cloudflare Access」。Cookie は本人が明示的にログインした
 * 結果なので、Access の JWT より優先する（両方あるときは Cookie のユーザーとして扱う）。
 * Access 使用時のユーザー解決は JWT の email を users.email と突合するだけで、
 * 「先頭のユーザー」のような代替はしない（#5）。
 */
/** セッションの版（`users.session_version`）。行が無ければ 1。 */
async function sessionVersion(db: D1Database, id: number): Promise<number> {
  const row = await db
    .prepare('SELECT session_version FROM users WHERE id = ?')
    .bind(id)
    .first<{ session_version: number }>();
  return row?.session_version ?? 1;
}

async function accountIdentity(
  c: Context<{ Bindings: Env }>,
): Promise<{ id: number; status: UserStatus } | null> {
  const fromCookie = await sessionIdentity(c);
  if (fromCookie) {
    // 削除済みユーザーの Cookie は無効。実在と版を確かめてから使う（issue #114）。
    const row = await c.env.DB.prepare('SELECT id, status, session_version FROM users WHERE id = ?')
      .bind(fromCookie.id)
      .first<{ id: number; status: UserStatus; session_version: number }>();
    if (!row) return null;
    if ((row.session_version ?? 1) !== fromCookie.version) return null;
    return { id: row.id, status: row.status };
  }
  const access = await accessIdentity(c);
  return access.kind === 'user' ? access.user : null;
}

async function accountUserId(c: Context<{ Bindings: Env }>): Promise<number | null> {
  return (await accountIdentity(c))?.id ?? null;
}

/** Access の JWT からユーザーを引く。Access 無効なら `none`。 */
type AccessLookup =
  | { kind: 'user'; user: { id: number; status: UserStatus } }
  | { kind: 'unregistered'; email: string }
  | { kind: 'none' };

async function accessIdentity(c: Context<{ Bindings: Env }>): Promise<AccessLookup> {
  if (!c.env.TEAM_DOMAIN || !c.env.POLICY_AUD) return { kind: 'none' };
  const result = await verifyAccess(c.req.raw, c.env);
  if (!result.ok) return { kind: 'none' };
  const email = normalizeEmail(result.email ?? '');
  if (!email) return { kind: 'none' };
  const row = await c.env.DB.prepare('SELECT id, status FROM users WHERE email = ?')
    .bind(email)
    .first<{ id: number; status: UserStatus }>();
  if (!row) return { kind: 'unregistered', email };
  return { kind: 'user', user: { id: row.id, status: row.status } };
}

/** ログイン中のユーザー（役割つき）。 */
async function currentUser(c: Context<{ Bindings: Env }>) {
  const id = await accountUserId(c);
  if (!id) return null;
  return userById(c.env.DB, id);
}

/** 管理者だけが通る。管理者でなければ null。 */
async function requireAdmin(c: Context<{ Bindings: Env }>) {
  const user = await currentUser(c);
  return user?.role === 'admin' ? user : null;
}

/** 監査ログ用: 操作している人のメールアドレス。 */
async function actorEmail(c: Context<{ Bindings: Env }>): Promise<string | null> {
  const id = await accountUserId(c);
  if (!id) return null;
  const row = await userById(c.env.DB, id);
  return row?.email ?? null;
}

/** ユーザー一覧・承認・削除。一覧は管理者だけが全件を見られる（一般ユーザーには自分だけ）。 */
app.get('/api/users', async (c) => {
  const me = await currentUser(c);
  if (!me) return c.json({ error: 'ログインが必要です' }, 401);
  const isAdmin = me.role === 'admin';
  // 一般ユーザーに他の人のメールアドレスを列挙させない（issue #13）。
  const users = isAdmin ? await listUsers(c.env.DB) : [me];
  return c.json({ me: me.id, isAdmin, users });
});

/** 承認（pending → active）。管理者のみ。 */
app.post('/api/users/:id/approve', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  const body = await readJson(c).catch(() => ({}) as Record<string, unknown>);
  const role: UserRole = body.role === 'admin' ? 'admin' : 'user';
  const targetId = int(c.req.param('id'));
  const target = await userById(c.env.DB, targetId);
  if (!target) return c.json({ error: 'ユーザーが見つかりません' }, 404);
  // 承認の対象は「承認待ち」だけ。承認済みユーザーの role を書き換える経路にしない（issue #121）。
  if (target.status !== 'pending') {
    return c.json({ error: 'このユーザーは承認済みです' }, 409);
  }
  if (!(await approveUser(c.env.DB, targetId, role))) {
    // 直前に別の管理者が承認した（status 条件で 0 件）。監査も重ねて残さない。
    return c.json({ error: 'このユーザーは承認済みです' }, 409);
  }
  // 誰を承認したかは管理者の操作として残す（issue #21）。
  await repo.recordAudit(
    c.env.DB,
    admin.id,
    { entity: 'user', entityId: targetId },
    'approve',
    { status: 'pending' },
    { status: 'active', role },
    admin.email,
  );
  return c.json({ ok: true, users: await listUsers(c.env.DB) });
});

app.delete('/api/users/:id', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  const target = int(c.req.param('id'));
  if (target === admin.id) return c.json({ error: '自分自身は削除できません' }, 400);
  const users = await listUsers(c.env.DB);
  const targetUser = users.find((user) => user.id === target);
  if (!targetUser) return c.json({ error: 'ユーザーが見つかりません' }, 404);
  if (targetUser.role === 'admin' && users.filter((user) => user.role === 'admin').length <= 1) {
    return c.json({ error: '最後の管理者は削除できません' }, 400);
  }
  // 方針（issue #9）: ユーザーとそのデータを完全削除し、監査ログだけを残す。
  // 削除と監査は同じ batch で確定させる（issue #97）。失敗すればユーザーは残る。
  const purged = await purgeUser(c.env.DB, c.env.ASSETS_KV, target, targetUser.email, admin.id);
  if (!purged) return c.json({ error: '最後の1人は削除できません' }, 400);
  return c.json({ ok: true, users: await listUsers(c.env.DB), purge: purged });
});

/** 監査ログの閲覧（管理者のみ）。検索と CSV 出力（issue #21）。 */
app.get('/api/audit', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  const rows = await repo.listAudit(c.env.DB, admin.id, {
    limit: int(c.req.query('limit'), 100),
    entity: str(c.req.query('entity'), 20),
    query: str(c.req.query('q'), 100),
  });
  return c.json({ rows });
});

app.get('/api/audit/export', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  // 修復前書き出し（?range=repair）は、修復で書き直す行をすべて含める。
  // 最新500行だけでは古い行が抜けるため、範囲を LIMIT なしで取る。
  // 画面の検索欄の書き出しは従来どおり検索つき・最新500行。
  const forRepair = c.req.query('range') === 'repair';
  const rows = forRepair
    ? await repo.listRepairAuditExport(c.env.DB, admin.id, (await repo.verifyAuditChainDetailed(c.env.DB, admin.id)).repairPreview)
    : await repo.listAudit(c.env.DB, admin.id, {
        limit: 500,
        entity: str(c.req.query('entity'), 20),
        query: str(c.req.query('q'), 100),
      });

  const header = ['行番号', '日時', '操作者', '対象', '対象ID', '請求書ID', '操作', '変更前', '変更後', 'ハッシュ'];
  const lines = [header.map(csvCell).join(',')];
  // ?range=repair は最初から昇順（古い順）で返る。その後は従来どおり新しい順で返るため反転する。
  const ordered = forRepair ? rows : [...rows].reverse();
  for (const row of ordered) {
    lines.push(
      [
        row.id,
        row.at,
        row.actor ?? '',
        row.entity,
        row.entity_id ?? '',
        row.invoice_id ?? '',
        row.action,
        row.before_json ?? '',
        row.after_json ?? '',
        row.hash,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  const body = `\uFEFF${lines.join('\r\n')}\r\n`;
  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="audit.csv"; filename*=UTF-8''${encodeURIComponent('監査ログ.csv')}`,
      'Cache-Control': 'no-store',
    },
  });
});

/**
 * 監査ログの状態と、残った発行済み PDF の一覧（管理者のみ）。
 *
 * - 監査: 壊れた行があれば `brokenId`、旧形式の行があれば `legacyIds` を返す。
 *   スタンプし損ねた行（再試行でも失敗した行）は `unstampedIds` に行番号で返す。
 *   修復の前に直す行数と影響範囲を `repairPreview` で返す（壊れた行があれば直さない）。
 *   旧形式は壊れではないが、IDの書き換えを検出できない弱さがあるため名前を出して知らせる。
 * - PDF: DBに無い KV キーを `orphanPdfs` として返す。`orphanPdfEntries` に90日ルールの判定と理由を付ける。
 *   列挙できなければ `orphanPdfError` を返す。
 */
app.get('/api/system/health', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  const audit = await repo.verifyAuditChainDetailed(c.env.DB, admin.id);
  const sweep = await repo.listOrphanPdfs(c.env.ASSETS_KV, c.env.DB, admin.id);
  return c.json({
    audit: {
      supported: true,
      brokenId: audit.brokenId,
      legacyIds: audit.legacyIds,
      unstampedIds: audit.unstampedIds,
      repairPreview: audit.repairPreview,
    },
    orphanPdfs: sweep.orphans,
    orphanPdfEntries: sweep.entries,
    ...(sweep.error ? { orphanPdfError: sweep.error } : {}),
  });
});

/** 旧形式の監査行を新形式へ直す（管理者のみ）。壊れた行があるときは直さず、その行を返す。 */
app.post('/api/audit/repair', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  try {
    const result = await repo.repairLegacyAuditChain(c.env.DB, admin.id);
    const audit = await repo.verifyAuditChainDetailed(c.env.DB, admin.id);
    return c.json({ repaired: result.repaired, brokenId: result.brokenId, audit });
  } catch (error) {
    if (error instanceof repo.AuditLeaseBusyError) {
      return c.json({ error: '他の更新と重なりました。少し待ってからもう一度お試しください。' }, 409);
    }
    throw error;
  }
});

/**
 * 残った発行済み PDF を削除する（管理者のみ）。
 *
 * 画面が状態欄で見たキーだけを渡す。渡されたキーのうち、DBに無く最終発行から90日以上経ったものだけを消す。
 * キーを渡さない呼び出しは受け付けない（画面のボタンは必ずキーと一緒に呼ぶ）。
 */
app.post('/api/orphan-pdfs/cleanup', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  const body = await readJson(c).catch(() => ({}) as Record<string, unknown>);
  const requested = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === 'string') : [];
  try {
    // 発行（`markIssued`）と同じ監査リースの中で削除する（P1-02）。
    return c.json(await repo.deleteOrphanPdfs(c.env.ASSETS_KV, c.env.DB, admin.id, requested));
  } catch (error) {
    if (error instanceof repo.AuditLeaseBusyError) {
      return c.json({ error: '他の更新と重なりました。少し待ってからもう一度お試しください。' }, 409);
    }
    throw error;
  }
});

app.get('/api/account', async (c) => {
  const id = await accountUserId(c);
  if (!id) return c.json({ error: 'ログインが必要です' }, 401);
  const row = await userById(c.env.DB, id);
  if (!row) return c.json({ error: 'ログインが必要です' }, 401);
  return c.json({ email: row.email, role: row.role, status: row.status });
});

app.post('/api/account/password', async (c) => {
  const id = await accountUserId(c);
  if (!id) return c.json({ error: 'ログインが必要です' }, 401);
  const body = await readJson(c);
  const current = str(body.current_password, 200).normalize('NFKC');
  const next = str(body.new_password, 200).normalize('NFKC');

  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>();
  if (!user) return c.json({ error: 'ログインが必要です' }, 401);
  if (!c.env.PASSWORD_PEPPER) return c.json({ error: 'パスワード認証が無効です' }, 400);
  if (!(await verifyPassword(c.env.PASSWORD_PEPPER, user.password_hash, current))) {
    return c.json({ error: '現在のパスワードが違います' }, 400);
  }
  if (current === next) return c.json({ error: '今と同じパスワードは使えません' }, 400);
  const problem = passwordProblem(next, user.email);
  if (problem) return c.json({ error: problem }, 400);

  // 版を進めて、他の端末の Cookie を失効させる（issue #114）。
  await updatePassword(c.env.DB, c.env.PASSWORD_PEPPER, id, next);
  // 変更した本人のセッションは切らない（新しい版で署名し直す）。
  c.header('Set-Cookie', await sessionCookie(c, id, await sessionVersion(c.env.DB, id)));
  return c.json({ ok: true });
});

app.put('/api/settings', async (c) => {
  const body = await readJson(c);
  const registrationNo = normalizeRegistrationNo(body.registration_no);
  // 空欄は「未登録事業者」として許す。非空なら T + 13桁だけ受け付ける（issue #20）。
  if (registrationNo && !isValidRegistrationNo(registrationNo)) {
    throw new HttpError(400, '登録番号は「T」+ 13桁の数字で入力してください');
  }
  const patch: Partial<Settings> = {
    company_name: str(body.company_name, 200),
    address: str(body.address, 500),
    tel: str(body.tel, 50),
    email: str(body.email, 200),
    registration_no: registrationNo,
    bank_info: str(body.bank_info, 1000),
    default_note: str(body.default_note, 2000),
    show_net_amount: flag(body.show_net_amount),
    show_issue_date: flag(body.show_issue_date),
    show_due_date: flag(body.show_due_date),
  };

  const owner = (await accountUserId(c))!;
  const current = await repo.getSettings(c.env.DB, owner);
  /** 新しく置いた画像（D1 が失敗したら片付ける）。 */
  const uploaded: { name: string; previous: string | null }[] = [];
  /** D1 の更新が確定してから消す旧画像。 */
  const stale: string[] = [];

  for (const kind of ['logo', 'hanko'] as const) {
    const key = `${kind}_file` as const;
    const value = body[`${kind}_data_url`];
    const previous = current[key];
    if (typeof value === 'string' && value.startsWith('data:')) {
      const image = parseImageDataUrl(value);
      // 内容ハッシュをキーに入れ、同じ拡張子の差し替えでも旧画像を上書きしない（issue #100）。
      const hash = await repo.hashBytes(image.bytes);
      const name = `${kind}-${hash.slice(0, 12)}.${image.ext}`;
      // 新しい画像を先に置く。旧画像は D1 の更新が通るまで消さない。
      await c.env.ASSETS_KV.put(imageKey(owner, name), image.bytes);
      uploaded.push({ name, previous });
      patch[key] = name;
      if (previous && previous !== name) stale.push(previous);
    } else if (value === null) {
      patch[key] = null;
      if (previous) stale.push(previous);
    }
  }

  let updated: Settings;
  try {
    updated = await repo.updateSettings(c.env.DB, owner, patch, await actorEmail(c));
  } catch (error) {
    // D1 が失敗したら、置いたばかりの新しい画像を片付ける（旧画像はそのまま残る）。
    for (const entry of uploaded) {
      if (entry.previous !== entry.name) {
        await c.env.ASSETS_KV.delete(imageKey(owner, entry.name)).catch(() => undefined);
      }
    }
    throw error;
  }

  // D1 の参照が切り替わってから旧画像を消す。失敗しても参照先は新しい画像/なしなので、孤児として残るだけ。
  for (const name of new Set(stale)) {
    await c.env.ASSETS_KV.delete(imageKey(owner, name)).catch((error: unknown) => {
      console.error(`旧画像を削除できませんでした: ${imageKey(owner, name)}`, error);
    });
  }

  return c.json(updated);
});

app.get('/api/customers', async (c) =>
  c.json(await repo.listCustomers(c.env.DB, (await accountUserId(c))!, c.req.query('include_archived') === '1')),
);

app.post('/api/customers', async (c) => {
  const customer = normalizeCustomer(await readJson(c));
  if (!customer.name) throw new HttpError(400, '顧客名を入力してください');
  return c.json(await repo.createCustomer(c.env.DB, (await accountUserId(c))!, customer, await actorEmail(c)), 201);
});

app.put('/api/customers/:id', async (c) => {
  const patch = normalizeCustomerPatch(await readJson(c));
  const updated = await repo.updateCustomer(
    c.env.DB,
    (await accountUserId(c))!,
    int(c.req.param('id')),
    patch,
    await actorEmail(c),
  );
  if (!updated) return c.json({ error: '顧客が見つかりません' }, 404);
  return c.json(updated);
});

app.get('/api/items', async (c) =>
  c.json(await repo.listItems(c.env.DB, (await accountUserId(c))!, c.req.query('include_archived') === '1')),
);

app.post('/api/items', async (c) => {
  const body = await readJson(c);
  const name = str(body.name, MAX_ITEM_NAME).trim();
  if (!name) throw new HttpError(400, '品目名を入力してください');
  const taxRate = int(body.tax_rate, 10);
  return c.json(
    await repo.createItem(
      c.env.DB,
      (await accountUserId(c))!,
      {
        name,
        unit: str(body.unit, MAX_ITEM_UNIT),
        unit_price: Math.min(MAX_UNIT_PRICE, Math.max(0, int(body.unit_price, 0))),
        tax_rate: TAX_RATES.includes(taxRate) ? taxRate : 10,
        tax_category: itemTaxCategory(TAX_RATES.includes(taxRate) ? taxRate : 10, body.tax_category),
      },
      await actorEmail(c),
    ),
    201,
  );
});

app.put('/api/items/:id', async (c) => {
  const patch = normalizeItemPatch(await readJson(c));
  const updated = await repo.updateItem(
    c.env.DB,
    (await accountUserId(c))!,
    int(c.req.param('id')),
    patch,
    await actorEmail(c),
  );
  if (!updated) return c.json({ error: '品目が見つかりません' }, 404);
  return c.json(updated);
});

app.get('/api/invoices', async (c) =>
  c.json(
    await repo.listInvoices(
      c.env.DB,
      (await accountUserId(c))!,
      str(c.req.query('q'), 100),
      str(c.req.query('status'), 10),
      {
        // ページ送り（issue #112）。未指定なら既定の50件。
        limit: int(c.req.query('limit'), repo.INVOICE_PAGE_SIZE),
        offset: int(c.req.query('offset'), 0),
      },
    ),
  ),
);

app.post('/api/invoices', async (c) => {
  try {
    return c.json(await repo.createInvoice(c.env.DB, (await accountUserId(c))!, undefined, await actorEmail(c)), 201);
  } catch (error) {
    if (error instanceof repo.InvoiceNumberConflictError) return c.json({ error: error.message }, 409);
    throw error;
  }
});

app.post('/api/invoices/preview', async (c) => {
  const raw = await readJson(c);
  const draft = normalizeInvoice(raw);
  if (!draft.number) draft.number = '（未採番）';
  const owner = (await accountUserId(c))!;
  let settings = await repo.getSettings(c.env.DB, owner);
  // 発行済みの編集画面は、発行時の会社情報・振込先でプレビューする（PDF/Excel と揃える）。
  const invoiceId = raw.invoice_id == null ? null : int(raw.invoice_id, -1);
  if (invoiceId != null && invoiceId > 0) {
    const invoice = await repo.getInvoice(c.env.DB, owner, invoiceId);
    if (invoice?.status === 'issued' && invoice.issued_settings) settings = invoice.issued_settings;
  }
  const base = fontBase(c.env);
  return c.json({
    html: renderInvoiceHtml(draft, settings, { fontHref: base ? `${base}/noto.css` : undefined }),
  });
});

/** 請求書明細を Excel（CSV, UTF-8 BOM）で出力する。一覧の検索・絞り込みを引き継ぐ。 */
app.get('/api/invoices/export', async (c) => {
  const owner = await accountUserId(c);
  if (!owner) return c.json({ error: 'ログインが必要です' }, 401);

  const rows = await repo.exportRows(
    c.env.DB,
    owner,
    str(c.req.query('q'), 100),
    str(c.req.query('status'), 10),
  );

  const header = ['請求書番号', '顧客名', '発行日', '支払期限', '状態', '品目', '数量', '単位', '単価', '金額', '税率(%)', '税区分'];
  const lines = [header.map(csvCell).join(',')];
  for (const row of rows) {
    lines.push(
      [
        row.number,
        row.customer_name,
        row.issue_date,
        row.due_date,
        row.status === 'issued' ? '発行済み' : '下書き',
        row.item_name,
        formatQuantity(row.quantity_milli),
        row.unit,
        row.unit_price,
        row.amount,
        row.tax_rate,
        row.tax_rate === 0 ? row.tax_category || '非課税' : '',
      ]
        .map(csvCell)
        .join(','),
    );
  }

  // Excel が UTF-8 と判別できるよう BOM を付け、改行は CRLF にする。
  const body = `\uFEFF${lines.join('\r\n')}\r\n`;
  const stamp = todayISO().replace(/-/g, '');
  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="invoices-${stamp}.csv"; filename*=UTF-8''${encodeURIComponent(`請求書一覧_${stamp}.csv`)}`,
      'Cache-Control': 'no-store',
    },
  });
});

/** 一覧の「Excel出力」。CSV と同じ列を、依存を増やさず組み立てた本物の .xlsx で返す。 */
app.get('/api/invoices/export.xlsx', async (c) => {
  const owner = await accountUserId(c);
  if (!owner) return c.json({ error: 'ログインが必要です' }, 401);

  const exported = await repo.exportRows(
    c.env.DB,
    owner,
    str(c.req.query('q'), 100),
    str(c.req.query('status'), 10),
  );

  const rows: XlsxCell[][] = [
    ['請求書番号', '顧客名', '発行日', '支払期限', '状態', '品目', '数量', '単位', '単価', '金額', '税率(%)', '税区分'],
  ];
  for (const row of exported) {
    rows.push([
      row.number,
      row.customer_name,
      row.issue_date,
      row.due_date,
      row.status === 'issued' ? '発行済み' : '下書き',
      row.item_name,
      Number(formatQuantity(row.quantity_milli)),
      row.unit,
      row.unit_price,
      row.amount,
      row.tax_rate,
      // 0% のときだけ区分を持つ（8/10% は空）。CSV と同じ規則（issue #126）。
      row.tax_rate === 0 ? row.tax_category || '非課税' : '',
    ]);
  }

  const body = createXlsx(rows, '請求書一覧');
  const stamp = todayISO().replace(/-/g, '');
  return new Response(body, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="invoices-${stamp}.xlsx"; filename*=UTF-8''${encodeURIComponent(`請求書一覧_${stamp}.xlsx`)}`,
      'Cache-Control': 'no-store',
    },
  });
});

/** 請求書テンプレート（空の請求書）の「Excel」。帳票と同じレイアウトの空テンプレートを返す。 */
app.get('/api/invoices/template.xlsx', async (c) => {
  const owner = await accountUserId(c);
  if (!owner) return c.json({ error: 'ログインが必要です' }, 401);

  const body = createStyledXlsx(invoiceTemplateXlsxSpec(), '請求書テンプレート');
  return new Response(body, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="invoice-template.xlsx"; filename*=UTF-8''${encodeURIComponent('請求書テンプレート.xlsx')}`,
      'Cache-Control': 'no-store',
    },
  });
});

/** 請求書1件の「Excel」。帳票と同じ A4 1枚のレイアウトを、スタイル付きの `.xlsx` で返す。 */
app.get('/api/invoices/:id/xlsx', async (c) => {
  const id = int(c.req.param('id'));
  const owner = (await accountUserId(c))!;
  const invoice = await repo.getInvoice(c.env.DB, owner, id);
  if (!invoice) return c.json({ error: '請求書が見つかりません' }, 404);
  const currentSettings = await repo.getSettings(c.env.DB, owner);
  // 発行済みは発行時点の会社情報・振込先で固定する（PDF と同じ）。下書きは現在の設定を使う。
  const settings =
    invoice.status === 'issued' && invoice.issued_settings ? invoice.issued_settings : currentSettings;

  const body = createStyledXlsx(invoiceXlsxSpec(invoice, settings), '請求書');
  const fileName = safeFileName(`請求書_${invoice.number}_${invoice.customer.name}.xlsx`);
  return new Response(body, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="invoice-${asciiFileName(invoice.number)}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Cache-Control': 'no-store',
    },
  });
});

app.get('/api/invoices/:id', async (c) => {
  const invoice = await repo.getInvoice(c.env.DB, (await accountUserId(c))!, int(c.req.param('id')));
  if (!invoice) return c.json({ error: '請求書が見つかりません' }, 404);
  return c.json(invoice);
});

app.put('/api/invoices/:id', async (c) => {
  const id = int(c.req.param('id'));
  const owner = (await accountUserId(c))!;
  if (!(await repo.getInvoice(c.env.DB, owner, id))) return c.json({ error: '請求書が見つかりません' }, 404);
  const raw = await readJson(c);
  const input = normalizeInvoice(raw);
  if (!input.number) throw new HttpError(400, '請求書番号を入力してください');
  // revision 未指定（旧クライアント）は楽観ロックなしで従来どおり保存する。
  // 値が入っているのに整数として読めないときは -1（絶対に当たらない版）として競合させる。
  // 0 を使うと、revision は 1 から始まるため同じ結果だが、正の値だけが版として有効なため明示する。
  const expectedRevision = raw.revision == null ? null : int(raw.revision, -1);
  try {
    return c.json(await repo.saveInvoice(c.env.DB, owner, id, input, await actorEmail(c), expectedRevision));
  } catch (error) {
    if (error instanceof repo.InvoiceConflictError) return c.json({ error: error.message }, 409);
    if (error instanceof repo.InvoiceLockedError) return c.json({ error: error.message }, 409);
    if (String(error).includes('UNIQUE')) {
      return c.json({ error: `請求書番号 ${input.number} は既に使われています` }, 409);
    }
    throw error;
  }
});

app.post('/api/invoices/:id/duplicate', async (c) => {
  try {
    const copy = await repo.duplicateInvoice(c.env.DB, (await accountUserId(c))!, int(c.req.param('id')), await actorEmail(c));
    if (!copy) return c.json({ error: '請求書が見つかりません' }, 404);
    return c.json(copy, 201);
  } catch (error) {
    if (error instanceof repo.InvoiceNumberConflictError) return c.json({ error: error.message }, 409);
    throw error;
  }
});

app.delete('/api/invoices/:id', async (c) => {
  if (!(await repo.deleteInvoice(c.env.DB, (await accountUserId(c))!, int(c.req.param('id')), await actorEmail(c)))) {
    return c.json({ error: '請求書が見つかりません' }, 404);
  }
  return c.body(null, 204);
});

/** PDF の応答。保存済みのものを返すときも同じヘッダを付ける。 */
function pdfResponse(pdf: Uint8Array | ArrayBuffer, invoice: { number: string; customer: { name: string } }): Response {
  const bytes = pdf instanceof Uint8Array ? pdf : new Uint8Array(pdf);
  const fileName = safeFileName(`請求書_${invoice.number}_${invoice.customer.name}.pdf`);
  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="invoice-${asciiFileName(invoice.number)}.pdf"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Content-Length': String(bytes.byteLength),
    },
  });
}

app.post('/api/invoices/:id/pdf', async (c) => {
  const id = int(c.req.param('id'));
  const owner = (await accountUserId(c))!;
  const invoice = await repo.getInvoice(c.env.DB, owner, id);
  if (!invoice) return c.json({ error: '請求書が見つかりません' }, 404);
  if (!invoice.customer.name.trim()) return c.json({ error: '宛名を入力してください' }, 400);
  if (!invoice.lines.length) return c.json({ error: '明細を1行以上入力してください' }, 400);

  // 発行済みなら、発行時に保存した PDF をそのまま返す（issue #12）。
  // 明示的に作り直すときだけ ?reissue=1 で新しい版を作る。
  const reissue = c.req.query('reissue') === '1';
  if (invoice.issued_pdf_key && !reissue) {
    const stored = (await c.env.ASSETS_KV.get(invoice.issued_pdf_key, 'arrayBuffer')) as ArrayBuffer | null;
    if (stored) return pdfResponse(stored, invoice);
    // KV から消えていたら作り直す（その場合も新しい版として保存する）。
  }

  const currentSettings = await repo.getSettings(c.env.DB, owner);
  // 発行済みで保存 PDF が消えていた場合は、発行時のスナップショットで作り直す。
  // `?reissue=1` は現在の設定で明示的に作り直すので、そのまま現在の設定を使う。
  const reuseIssuedSettings = invoice.status === 'issued' && invoice.issued_settings != null && !reissue;
  const settings = reuseIssuedSettings ? invoice.issued_settings! : currentSettings;
  // 発行元の会社名が空だと、誰が発行したか分からない証憑になる（issue #109）。
  if (!settings.company_name.trim()) {
    return c.json({ error: '発行元の会社名を設定してください（設定 → 発行元）' }, 400);
  }
  const [logoUrl, hankoUrl] = await Promise.all([
    settings.logo_file ? imageDataUrl(c.env, owner, settings.logo_file) : Promise.resolve(null),
    settings.hanko_file ? imageDataUrl(c.env, owner, settings.hanko_file) : Promise.resolve(null),
  ]);
  const base = fontBase(c.env);

  // PDF のページは Access の外から取得できないため、画像は data URL で埋め込む。
  const html = renderInvoiceHtml(invoice, settings, {
    logoUrl,
    hankoUrl,
    fontHref: base ? `${base}/noto.css` : undefined,
  });

  // 回数制限と同時実行制御（issue #15）。描画の前に枠を取り、必ず finally で返す。
  const slot = await acquirePdfSlot(c.env.DB, owner);
  if (!slot.ok) {
    const retryAfter = retryAfterSeconds(slot.retryAt);
    c.header('Retry-After', String(retryAfter));
    return c.json(
      {
        error: slot.message,
        retryAt: new Date(slot.retryAt).toISOString(),
        retry_after_seconds: retryAfter,
      },
      slot.reason === 'rate-limit' ? 429 : 503,
    );
  }

  try {
    const pdf = await renderPdf(html, c.env);
    const hash = await repo.hashBytes(pdf);
    const key = `issued/${owner}/${id}/${hash}.pdf`;
    // 描画中に別の保存が入っていたら、リースを取る前に止める。リースの中で
    // 競合しても内容は変わらないが、「他の更新と重なりました」と紛らわしくなる。
    const currentBeforeIssue = await repo.getInvoice(c.env.DB, owner, id);
    if (
      currentBeforeIssue == null ||
      currentBeforeIssue.revision !== (invoice.revision ?? 1) ||
      (invoice.status === 'issued' && currentBeforeIssue.issued_hash !== (invoice.issued_hash ?? null))
    ) {
      return c.json({ error: '請求書が更新されました。再読み込みしてから発行してください。' }, 409);
    }
    try {
      // PDF の実体を置く（`store`）も `markIssued` のリースの中で行う。
      // リースの外で置くと、その間に孤児削除が正規の PDF を消せる（P1-02）。
      // 登録に失敗したときの後片付け（`discard`）もリースの中で行う。
      await repo.markIssued(
        c.env.DB,
        owner,
        id,
        // スナップショットを再利用するときは渡さない（COALESCE で既存の発行時設定を保つ）。
        { hash, key, actor: await actorEmail(c), settings: reuseIssuedSettings ? undefined : settings },
        invoice.revision ?? 1,
        {
          requireDraft: invoice.status !== 'issued' && !reissue,
          // 発行済みを作り直すときは、描画前に読んだ issued_hash から変わっていないことを条件にする（issue #116）。
          expectedIssuedHash: invoice.status === 'issued' ? (invoice.issued_hash ?? null) : undefined,
          store: () => c.env.ASSETS_KV.put(key, pdf),
          discard: () => c.env.ASSETS_KV.delete(key),
        },
      );
    } catch (error) {
      if (error instanceof repo.InvoiceConflictError) {
        return c.json({ error: '請求書が更新されました。再読み込みしてから発行してください。' }, 409);
      }
      throw error;
    }

    // 成功した1回分だけを回数として記録する（失敗した描画で枠を消費しない。issue #123）。
    await recordPdfRender(c.env.DB, owner);

    // 残量を返して、どこまで使ったか見えるようにする。
    console.log(`pdf render owner=${owner} invoice=${id} remaining=${slot.remaining}`);
    const response = pdfResponse(pdf, invoice);
    response.headers.set('X-Pdf-Quota-Remaining', String(slot.remaining));
    return response;
  } finally {
    await slot.release();
  }
});

/** ロゴ・印影の配信（KV）。該当しないパスは Static Assets（React のJS/CSS）へ流す。 */
app.get('/assets/:name', async (c) => {
  const name = c.req.param('name');
  if (!/^(logo|hanko)(-[a-f0-9]{12})?\.(png|jpg)$/.test(name)) return c.env.ASSETS.fetch(c.req.raw);
  // `/api/*` のミドルウェアは `/assets` に効かないので、ここでも状態を見る（issue #124）。
  const account = await accountIdentity(c);
  if (!account) return c.json({ error: 'ログインが必要です' }, 401);
  if (account.status !== 'active') {
    return c.json({ error: '管理者の承認待ちです。承認されるまでお待ちください。' }, 403);
  }
  const owner = account.id;
  const bytes = (await c.env.ASSETS_KV.get(imageKey(owner, name), 'arrayBuffer')) as ArrayBuffer | null;
  if (!bytes) return c.env.ASSETS.fetch(c.req.raw);
  return new Response(bytes, {
    headers: { 'Content-Type': contentTypeOf(name), 'Cache-Control': 'private, max-age=300' },
  });
});

// 静的な画面（React）は Static Assets から返す。ここまで来たものは SPA のルート。
app.get('*', async (c) => c.env.ASSETS.fetch(c.req.raw));

app.notFound((c) => c.json({ error: 'not found' }, 404));

app.onError((error, c) => {
  if (error instanceof HttpError) return c.json({ error: error.message }, error.status as 400);
  if (error instanceof PdfUnavailableError) return c.json({ error: error.message }, 503);
  // 監査鎖の取り合いが続いた場合はやり直しを促す（issue #42）。
  if (error instanceof repo.AuditLeaseBusyError) return c.json({ error: error.message }, 409);
  // 発行済みの請求書への変更・削除は 409（issue #6 / #119）。
  // 各ルートで個別に捕まえず、ここで一度だけ変換する。
  if (error instanceof repo.InvoiceLockedError) return c.json({ error: error.message }, 409);
  // 既知の一意制約違反は 409（エラー文にはテーブル名・制約名が入るので返さない）。
  if (repo.isUniqueViolation(error)) return c.json({ error: '同じ内容が既に登録されています' }, 409);
  // 詳細（SQL・スキーマ・制約名）はログにだけ残し、応答は汎用文言にする（issue #22）。
  console.error(error);
  return c.json({ error: 'サーバーエラーが発生しました。時間をおいてもう一度お試しください。' }, 500);
});

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;

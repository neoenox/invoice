import { Hono } from 'hono';
import type { Context } from 'hono';
import { formatQuantity, monthEnd, todayISO } from '../shared/calc';
import { csvCell } from '../shared/csv';
import { HONORIFICS, type CustomerSnapshot, type InvoiceInput, type InvoiceLine, type Settings } from '../shared/types';
import { renderInvoiceHtml } from '../server/template';
import { verifyAccess } from './auth';
import type { Env } from './env';
import { gate, clearSessionCookie, sessionCookie, sessionUserId } from './gate';
import {
  approveUser,
  clearFailures,
  createFirstAdmin,
  createUser,
  deleteUser,
  findUser,
  listUsers,
  normalizeEmail,
  passwordProblem,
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
import * as repo from './repo';

const TAX_RATES = [10, 8, 0];
const MAX_LINES = 300;
const MAX_QUANTITY_MILLI = 999_999_999_000;
const MAX_UNIT_PRICE = 999_999_999_999;
const MAX_LINE_AMOUNT = 999_999_999_999;

/** 無料枠の CPU 10ms を守るため、アップロード画像は 200KB まで。 */
const MAX_IMAGE_BYTES = 200 * 1024;
/** 請求書1件の JSON は 1MB もあれば十分。12MB のパースは CPU 制限に触れる。 */
const MAX_BODY_BYTES = 1024 * 1024;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function str(value: unknown, maxLength = 2000): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

function int(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function isRealDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isoDate(value: unknown, fallback: string): string {
  const text = str(value, 10).trim();
  if (!text) return fallback;
  if (!isRealDate(text)) throw new HttpError(400, `日付が正しくありません: ${text}`);
  return text;
}

function normalizeCustomer(raw: unknown): CustomerSnapshot {
  const source = (raw ?? {}) as Record<string, unknown>;
  const honorific = str(source.honorific, 4);
  return {
    name: str(source.name, 200).trim(),
    department: str(source.department, 200),
    honorific: (HONORIFICS as readonly string[]).includes(honorific) ? honorific : '御中',
    postal_code: str(source.postal_code, 20),
    address: str(source.address, 500),
    email: str(source.email, 200),
  };
}

function normalizeLines(raw: unknown): InvoiceLine[] {
  const lines = Array.isArray(raw) ? raw.slice(0, MAX_LINES) : [];
  return lines.map((entry) => {
    const line = (entry ?? {}) as Record<string, unknown>;
    const taxRate = int(line.tax_rate, 10);
    const quantityMilli = Math.max(0, int(line.quantity_milli, 0));
    const unitPrice = Math.max(0, int(line.unit_price, 0));
    if (quantityMilli > MAX_QUANTITY_MILLI) throw new HttpError(400, '数量が大きすぎます');
    if (unitPrice > MAX_UNIT_PRICE) throw new HttpError(400, '単価が大きすぎます');
    if (quantityMilli * unitPrice > MAX_LINE_AMOUNT * 1000) throw new HttpError(400, '明細の金額が大きすぎます');
    return {
      item_id: line.item_id == null ? null : int(line.item_id),
      name: str(line.name, 300),
      quantity_milli: quantityMilli,
      unit: str(line.unit, 20),
      unit_price: unitPrice,
      tax_rate: TAX_RATES.includes(taxRate) ? taxRate : 10,
    };
  });
}

function normalizeInvoice(raw: unknown): InvoiceInput {
  const source = (raw ?? {}) as Record<string, unknown>;
  const issueDate = isoDate(source.issue_date, todayISO());
  return {
    number: str(source.number, 40).trim(),
    issue_date: issueDate,
    due_date: isoDate(source.due_date, monthEnd(issueDate, 1)),
    status: source.status === 'issued' ? 'issued' : 'draft',
    customer: normalizeCustomer(source.customer),
    note: str(source.note, 5000),
    lines: normalizeLines(source.lines),
  };
}

function safeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 80);
}

/** ブラウザの通常のフォーム送信で来たか（パスワード保存を促すため、こちらは303で返す）。 */
function isFormPost(c: Context<{ Bindings: Env }>): boolean {
  return (c.req.header('content-type') ?? '').includes('application/x-www-form-urlencoded');
}

/** JSON でも通常のフォーム送信でも受け取れる。 */
async function readBody(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown>> {
  if (isFormPost(c)) {
    const form = await c.req.parseBody();
    return form as Record<string, unknown>;
  }
  return readJson(c);
}

async function readJson(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'リクエストが大きすぎます');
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

  const binary = atob(match[2] ?? '');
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

  if (await tooManyAttempts(c.env.ASSETS_KV, email)) {
    return fail(429, '失敗が続いています。15分ほど待ってからお試しください。');
  }
  const user = await findUser(c.env.DB, email);
  const valid = user ? await verifyPassword(c.env.PASSWORD_PEPPER, user.password_hash, password) : false;
  if (!user || !valid) {
    await recordFailure(c.env.ASSETS_KV, email);
    return fail(401, 'メールアドレスまたはパスワードが違います');
  }
  await clearFailures(c.env.ASSETS_KV, email);
  c.header('Set-Cookie', await sessionCookie(c, user.id));
  if (formPost) return c.redirect('/', 303);
  return c.json({ ok: true, email: user.email });
});

app.post('/api/auth/signup', async (c) => {
  const formPost = isFormPost(c);
  const fail = (status: 400 | 403 | 409, code: string, message: string) =>
    formPost ? c.redirect(`/?auth=${code}`, 303) : c.json({ error: message }, status);

  if (!c.env.PASSWORD_PEPPER) return fail(400, 'signup-error', 'パスワード認証が無効です');
  const body = await readBody(c);
  const email = str(body.email, 200).trim();
  const password = str(body.password, 200).normalize('NFKC');
  const token = str(body.token, 200);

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
    c.header('Set-Cookie', await sessionCookie(c, id));
    if (formPost) return c.redirect('/', 303);
    return c.json({ ok: true, email, role: 'admin', status: 'active' }, 201);
  }
  if ((await userCount(c.env.DB)) === 0) {
    return fail(403, 'signup-token', '最初の登録には初期設定用のトークンが必要です');
  }

  // トークンなし = 一般ユーザー（管理者の承認待ち）
  const id = await createUser(c.env.DB, c.env.PASSWORD_PEPPER, email, password, 'user', 'pending');
  c.header('Set-Cookie', await sessionCookie(c, id));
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
async function accountIdentity(
  c: Context<{ Bindings: Env }>,
): Promise<{ id: number; status: UserStatus } | null> {
  const fromCookie = await sessionUserId(c);
  if (fromCookie) {
    // 削除済みユーザーの Cookie は無効。実在を確かめてから使う。
    const row = await c.env.DB.prepare('SELECT id, status FROM users WHERE id = ?')
      .bind(fromCookie)
      .first<{ id: number; status: UserStatus }>();
    return row ?? null;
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

/** ユーザー一覧・追加・削除（ログイン中の人は全員管理者として扱う）。 */
app.get('/api/users', async (c) => {
  const me = await currentUser(c);
  if (!me) return c.json({ error: 'ログインが必要です' }, 401);
  return c.json({ me: me.id, isAdmin: me.role === 'admin', users: await listUsers(c.env.DB) });
});

/** 承認（pending → active）。管理者のみ。 */
app.post('/api/users/:id/approve', async (c) => {
  if (!(await requireAdmin(c))) return c.json({ error: '管理者のみ操作できます' }, 403);
  const body = await readJson(c).catch(() => ({}) as Record<string, unknown>);
  const role: UserRole = body.role === 'admin' ? 'admin' : 'user';
  if (!(await approveUser(c.env.DB, int(c.req.param('id')), role))) {
    return c.json({ error: 'ユーザーが見つかりません' }, 404);
  }
  return c.json({ ok: true, users: await listUsers(c.env.DB) });
});

app.delete('/api/users/:id', async (c) => {
  const admin = await requireAdmin(c);
  if (!admin) return c.json({ error: '管理者のみ操作できます' }, 403);
  const target = int(c.req.param('id'));
  if (target === admin.id) return c.json({ error: '自分自身は削除できません' }, 400);
  const users = await listUsers(c.env.DB);
  const targetUser = users.find((user) => user.id === target);
  if (targetUser?.role === 'admin' && users.filter((user) => user.role === 'admin').length <= 1) {
    return c.json({ error: '最後の管理者は削除できません' }, 400);
  }
  if (!(await deleteUser(c.env.DB, target))) {
    return c.json({ error: '最後の1人は削除できません' }, 400);
  }
  return c.json({ ok: true, users: await listUsers(c.env.DB) });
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

  await updatePassword(c.env.DB, c.env.PASSWORD_PEPPER, id, next);
  return c.json({ ok: true });
});

app.put('/api/settings', async (c) => {
  const body = await readJson(c);
  const patch: Partial<Settings> = {
    company_name: str(body.company_name, 200),
    address: str(body.address, 500),
    tel: str(body.tel, 50),
    email: str(body.email, 200),
    registration_no: str(body.registration_no, 20),
    bank_info: str(body.bank_info, 1000),
    default_note: str(body.default_note, 2000),
  };

  const owner = (await accountUserId(c))!;
  const current = await repo.getSettings(c.env.DB, owner);
  for (const kind of ['logo', 'hanko'] as const) {
    const key = `${kind}_file` as const;
    const value = body[`${kind}_data_url`];
    if (typeof value === 'string' && value.startsWith('data:')) {
      const image = parseImageDataUrl(value);
      const name = `${kind}.${image.ext}`;
      await c.env.ASSETS_KV.put(imageKey(owner, name), image.bytes);
      if (current[key] && current[key] !== name) await c.env.ASSETS_KV.delete(imageKey(owner, current[key]));
      patch[key] = name;
    } else if (value === null) {
      if (current[key]) await c.env.ASSETS_KV.delete(imageKey(owner, current[key]));
      patch[key] = null;
    }
  }

  return c.json(await repo.updateSettings(c.env.DB, owner, patch));
});

app.get('/api/customers', async (c) =>
  c.json(await repo.listCustomers(c.env.DB, (await accountUserId(c))!, c.req.query('include_archived') === '1')),
);

app.post('/api/customers', async (c) => {
  const customer = normalizeCustomer(await readJson(c));
  if (!customer.name) throw new HttpError(400, '顧客名を入力してください');
  return c.json(await repo.createCustomer(c.env.DB, (await accountUserId(c))!, customer), 201);
});

app.put('/api/customers/:id', async (c) => {
  const body = await readJson(c);
  const patch: Record<string, string | number> = {};
  for (const key of ['name', 'department', 'honorific', 'postal_code', 'address', 'email'] as const) {
    if (body[key] !== undefined) patch[key] = str(body[key], 500);
  }
  if (body.is_archived !== undefined) patch.is_archived = int(body.is_archived) ? 1 : 0;
  if (patch.name === '') throw new HttpError(400, '顧客名を入力してください');
  const updated = await repo.updateCustomer(c.env.DB, (await accountUserId(c))!, int(c.req.param('id')), patch);
  if (!updated) return c.json({ error: '顧客が見つかりません' }, 404);
  return c.json(updated);
});

app.get('/api/items', async (c) =>
  c.json(await repo.listItems(c.env.DB, (await accountUserId(c))!, c.req.query('include_archived') === '1')),
);

app.post('/api/items', async (c) => {
  const body = await readJson(c);
  const name = str(body.name, 300).trim();
  if (!name) throw new HttpError(400, '品目名を入力してください');
  const taxRate = int(body.tax_rate, 10);
  return c.json(
    await repo.createItem(c.env.DB, (await accountUserId(c))!, {
      name,
      unit: str(body.unit, 20),
      unit_price: Math.min(MAX_UNIT_PRICE, Math.max(0, int(body.unit_price, 0))),
      tax_rate: TAX_RATES.includes(taxRate) ? taxRate : 10,
    }),
    201,
  );
});

app.put('/api/items/:id', async (c) => {
  const body = await readJson(c);
  const patch: Record<string, string | number> = {};
  if (body.name !== undefined) patch.name = str(body.name, 300).trim();
  if (body.unit !== undefined) patch.unit = str(body.unit, 20);
  if (body.unit_price !== undefined) patch.unit_price = Math.max(0, int(body.unit_price, 0));
  if (body.tax_rate !== undefined) {
    const taxRate = int(body.tax_rate, 10);
    patch.tax_rate = TAX_RATES.includes(taxRate) ? taxRate : 10;
  }
  if (body.is_archived !== undefined) patch.is_archived = int(body.is_archived) ? 1 : 0;
  if (patch.name === '') throw new HttpError(400, '品目名を入力してください');
  const updated = await repo.updateItem(c.env.DB, (await accountUserId(c))!, int(c.req.param('id')), patch);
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
    ),
  ),
);

app.post('/api/invoices', async (c) =>
  c.json(await repo.createInvoice(c.env.DB, (await accountUserId(c))!), 201),
);

app.post('/api/invoices/preview', async (c) => {
  const draft = normalizeInvoice(await readJson(c));
  if (!draft.number) draft.number = '（未採番）';
  const settings = await repo.getSettings(c.env.DB, (await accountUserId(c))!);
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

  const header = ['請求書番号', '顧客名', '発行日', '支払期限', '状態', '品目', '数量', '単位', '単価', '金額', '税率(%)'];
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
  const expectedRevision = raw.revision == null ? null : int(raw.revision, 0);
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
  const copy = await repo.duplicateInvoice(c.env.DB, (await accountUserId(c))!, int(c.req.param('id')), await actorEmail(c));
  if (!copy) return c.json({ error: '請求書が見つかりません' }, 404);
  return c.json(copy, 201);
});

app.delete('/api/invoices/:id', async (c) => {
  if (!(await repo.deleteInvoice(c.env.DB, (await accountUserId(c))!, int(c.req.param('id')), await actorEmail(c)))) {
    return c.json({ error: '請求書が見つかりません' }, 404);
  }
  return c.body(null, 204);
});

app.post('/api/invoices/:id/pdf', async (c) => {
  const id = int(c.req.param('id'));
  const owner = (await accountUserId(c))!;
  const invoice = await repo.getInvoice(c.env.DB, owner, id);
  if (!invoice) return c.json({ error: '請求書が見つかりません' }, 404);
  if (!invoice.customer.name.trim()) return c.json({ error: '宛名を入力してください' }, 400);
  if (!invoice.lines.length) return c.json({ error: '明細を1行以上入力してください' }, 400);

  const settings = await repo.getSettings(c.env.DB, owner);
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
  const pdf = await renderPdf(html, c.env);

  if (invoice.status !== 'issued') await repo.setInvoiceStatus(c.env.DB, owner, id, 'issued', await actorEmail(c));

  const fileName = safeFileName(`請求書_${invoice.number}_${invoice.customer.name}.pdf`);
  return new Response(pdf, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="invoice-${safeFileName(invoice.number)}.pdf"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Content-Length': String(pdf.byteLength),
    },
  });
});

/** ロゴ・印影の配信（KV）。該当しないパスは Static Assets（React のJS/CSS）へ流す。 */
app.get('/assets/:name', async (c) => {
  const name = c.req.param('name');
  if (!/^(logo|hanko)\.(png|jpg)$/.test(name)) return c.env.ASSETS.fetch(c.req.raw);
  const owner = await accountUserId(c);
  if (!owner) return c.json({ error: 'ログインが必要です' }, 401);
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
  console.error(error);
  return c.json({ error: error instanceof Error ? error.message : 'サーバーエラー' }, 500);
});

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;

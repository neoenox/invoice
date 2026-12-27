import type { D1Database } from '@cloudflare/workers-types';
import { userDeletionAuditStatement, withAuditLease } from './repo';

/**
 * パスワードの保存形式。
 *
 * `pbkdf2$sha256$<iterations>$<salt>$<hash>`（salt/hash は base64url）。
 * 反復回数は保存文字列に入れてあるので、後から増やしても既存ユーザーはログインできる
 * （ログイン成功時に新しい回数で保存し直す）。
 *
 * 無料枠は1リクエスト CPU 10ms なので、回数は控えめにする代わりに
 *   - サーバー側の秘密（PASSWORD_PEPPER）をパスワードに前置する
 *   - ログイン失敗を D1（login_failures）で回数制限する
 * の2つで補う。DBとsecretの両方が漏れない限り総当たりできない。
 */

export type UserRole = 'admin' | 'user';

/** active = 承認済み（使える） / pending = 登録直後（管理者の承認待ち） */
export type UserStatus = 'active' | 'pending';

export interface UserRow {
  id: number;
  email: string;
  salt: string;
  password_hash: string;
  created_at: string;
  role: UserRole;
  status: UserStatus;
  /** セッションの版。パスワード変更で進め、古い Cookie を失効させる（issue #114）。 */
  session_version: number;
}

const encoder = new TextEncoder();
const ALGORITHM = 'pbkdf2';
const DIGEST = 'sha256';

/** この回数で保存する。既存の保存値はそれぞれの回数で検証する。 */
export const CURRENT_ITERATIONS = 100_000;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function randomToken(byteLength = 16): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function derive(pepper: string, salt: Uint8Array<ArrayBuffer>, password: string, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(`${pepper}:${password}`), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(pepper: string, password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(pepper, salt, password, CURRENT_ITERATIONS);
  return `${ALGORITHM}$${DIGEST}$${CURRENT_ITERATIONS}$${toBase64Url(salt)}$${toBase64Url(hash)}`;
}

/** 保存値と照合する。形式が古い/壊れている場合は false。 */
export async function verifyPassword(pepper: string, stored: string, password: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 5) return false;
  const [algorithm, digest, iterationsText, saltText, hashText] = parts as [string, string, string, string, string];
  if (algorithm !== ALGORITHM || digest !== DIGEST) return false;
  const iterations = Number(iterationsText);
  if (!Number.isFinite(iterations) || iterations < 1) return false;
  const expected = fromBase64Url(hashText);
  const actual = await derive(pepper, fromBase64Url(saltText), password, iterations);
  return safeEqual(toBase64Url(actual), toBase64Url(expected));
}

/** 長さに依存しない比較。 */
export function safeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

const MIN_LENGTH = 12;
const COMMON = new Set([
  'password',
  'password1234',
  'passw0rd1234',
  'qwertyuiop12',
  '123456789012',
  'abcdefghijkl',
  'iloveyou1234',
  'adminadmin12',
  'zaq12wsxcde3',
]);

/** パスワードの方針。問題があればメッセージ、無ければ null。 */
export function passwordProblem(password: string, email: string): string | null {
  if (password.length < MIN_LENGTH) return `パスワードは${MIN_LENGTH}文字以上にしてください。`;
  if (password.length > 200) return 'パスワードが長すぎます。';
  if (COMMON.has(password.toLowerCase())) return '推測されやすいパスワードです。別のものを指定してください。';
  if (new Set(password).size === 1) return '同じ文字だけのパスワードは使えません。';
  const local = normalizeEmail(email).split('@')[0] ?? '';
  if (local.length >= 4 && password.toLowerCase().includes(local)) {
    return 'メールアドレスを含むパスワードは使えません。';
  }
  return null;
}

export async function findUser(db: D1Database, email: string): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM users WHERE email = ?').bind(normalizeEmail(email)).first<UserRow>();
}

export async function userCount(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS count FROM users').first<{ count: number }>();
  return row?.count ?? 0;
}

export interface UserSummary {
  id: number;
  email: string;
  created_at: string;
  role: UserRole;
  status: UserStatus;
}

/** ログインできるユーザーの一覧（パスワード関連は返さない）。 */
export async function listUsers(db: D1Database): Promise<UserSummary[]> {
  const result = await db
    .prepare('SELECT id, email, created_at, role, status FROM users ORDER BY id')
    .all<UserSummary>();
  return result.results ?? [];
}

export async function userById(db: D1Database, id: number): Promise<UserSummary | null> {
  return db
    .prepare('SELECT id, email, created_at, role, status FROM users WHERE id = ?')
    .bind(id)
    .first<UserSummary>();
}

/** 削除する前に数えた件数（監査ログと応答に残す）。 */
export interface UserDataCounts {
  invoices: number;
  invoiceLines: number;
  customers: number;
  items: number;
}

/** KV の一覧・削除だけを使う最小の型（テストで差し替えられるように）。 */
export interface KVAssetsLike {
  list(options?: { prefix?: string; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
  delete(key: string): Promise<void>;
}

/** このユーザーが持っている D1 の行数を数える（監査ログ用）。 */
export async function userDataCounts(db: D1Database, id: number): Promise<UserDataCounts> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM invoices WHERE owner_id = ?1) AS invoices,
         (SELECT COUNT(*) FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE owner_id = ?1)) AS invoiceLines,
         (SELECT COUNT(*) FROM customers WHERE owner_id = ?1) AS customers,
         (SELECT COUNT(*) FROM items WHERE owner_id = ?1) AS items`,
    )
    .bind(id)
    .first<UserDataCounts>();
  return row ?? { invoices: 0, invoiceLines: 0, customers: 0, items: 0 };
}

/**
 * ユーザーに紐づく資産（画像・発行済み PDF）を KV から消す。
 * 失敗したキーを返す（残骸を黙って見逃さない）。
 */
export async function deleteUserAssets(kv: KVAssetsLike, ownerId: number): Promise<string[]> {
  const failed: string[] = [];
  const keys: string[] = [];
  for (const prefix of [`image/${ownerId}/`, `issued/${ownerId}/`]) {
    let cursor: string | undefined;
    do {
      const page = await kv.list({ prefix, cursor });
      for (const key of page.keys) keys.push(key.name);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  for (const key of keys) {
    try {
      await kv.delete(key);
    } catch {
      failed.push(key);
    }
  }
  return failed;
}

/**
 * ユーザーを完全削除する（issue #9）。
 *
 * 方針: ユーザー行・請求書・明細・顧客・品目・設定・ログイン失敗カウンタ・KV の画像と
 * 発行 PDF を消す。監査ログは残す（誰がいつ何を消したかの記録なので、削除対象にしない）。
 * 残り1人のときは削除しない（最後の管理者を消さないための最終防衛。呼び出し側でも判定する）。
 *
 * 順序: 先に D1 を batch で消し切り、そのあと KV を消す（issue #48）。
 * KV を先に消すと、D1 の削除が失敗したときに「画像と PDF だけ無いアカウント」が残る。
 * 逆順なら D1 が失敗しても何も失われない。KV の削除が失敗した場合は、D1 は既に消えて
 * いるので、失敗キーを返して孤児を応答と監査ログで分かるようにする（キーは owner id の
 * 接頭辞で決まるので、あとから同じ操作で掃除できる）。
 *
 * 削除の監査ログは同じ batch に入れる（issue #97）。`actor`（操作した管理者の id）を渡すと
 * その人の鎖に記録し、監査 INSERT が失敗すればユーザーもデータも消えない。監査リースは
 * 操作する側（actor）で取り、削除対象のリースは batch の中で掃除する。
 */
export async function purgeUser(
  db: D1Database,
  kv: KVAssetsLike,
  id: number,
  email: string,
  actor?: number | null,
): Promise<(UserDataCounts & { assetsFailed: string[] }) | null> {
  if ((await userCount(db)) <= 1) return null;
  return withAuditLease(db, actor ?? id, async (db) => {
    const counts = await userDataCounts(db, id);
    // 監査の「誰が」は操作した管理者（削除対象の行は消えるので、後から引けない）。
    const operatorEmail = actor ? (await userById(db, actor))?.email ?? null : null;
    const audit = actor
      ? await userDeletionAuditStatement(db, actor, id, { email, ...counts }, operatorEmail)
      : null;
    try {
      await db.batch([
        db
          .prepare('DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE owner_id = ?)')
          .bind(id),
        db.prepare('DELETE FROM invoices WHERE owner_id = ?').bind(id),
        db.prepare('DELETE FROM customers WHERE owner_id = ?').bind(id),
        db.prepare('DELETE FROM items WHERE owner_id = ?').bind(id),
        db.prepare('DELETE FROM user_settings WHERE user_id = ?').bind(id),
        db.prepare('DELETE FROM users WHERE id = ?').bind(id),
        db.prepare('DELETE FROM login_failures WHERE email = ?').bind(normalizeEmail(email)),
        db.prepare('DELETE FROM audit_lease WHERE owner_id = ?').bind(id),
        ...(audit ? [audit] : []),
      ]);
    } catch (error) {
      // 最後の管理者は消せない（migrations/0020 のトリガ）。batch は巻き戻っている。
      if (String(error).includes('last_admin')) return null;
      throw error;
    }
    const assetsFailed = await deleteUserAssets(kv, id);
    return { ...counts, assetsFailed };
  });
}

export async function createUser(
  db: D1Database,
  pepper: string,
  email: string,
  password: string,
  role: UserRole = 'user',
  status: UserStatus = 'pending',
): Promise<number> {
  const stored = await hashPassword(pepper, password);
  const result = await db
    .prepare('INSERT INTO users (email, salt, password_hash, created_at, role, status) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(normalizeEmail(email), 'pbkdf2', stored, new Date().toISOString(), role, status)
    .run();
  return Number(result.meta.last_row_id);
}

/**
 * 最初の管理者を作る。users が空のときだけ成功する。
 *
 * 判定と挿入を1文（`INSERT ... SELECT ... WHERE NOT EXISTS`）で行い、DB 側で原子的に
 * 保証するので、同時に呼ばれても管理者は1人しかできない。既にユーザーがいれば null。
 * 初期設定トークン（SETUP_TOKEN）の用途はこの1人だけで、2人目以降には使えない。
 */
export async function createFirstAdmin(
  db: D1Database,
  pepper: string,
  email: string,
  password: string,
): Promise<number | null> {
  const stored = await hashPassword(pepper, password);
  const result = await db
    .prepare(
      `INSERT INTO users (email, salt, password_hash, created_at, role, status)
       SELECT ?, 'pbkdf2', ?, ?, 'admin', 'active'
       WHERE NOT EXISTS (SELECT 1 FROM users)`,
    )
    .bind(normalizeEmail(email), stored, new Date().toISOString())
    .run();
  return result.meta.changes > 0 ? Number(result.meta.last_row_id) : null;
}

/**
 * 承認する（pending → active）。ロールも同時に変えられる。
 *
 * `status = 'pending'` を条件にする（issue #121）。これが無いと、管理者が既存の
 * アクティブな管理者（自分自身を含む）に `{ role: 'user' }` を送るだけで降格でき、
 * 管理者が 0 人になり得る。条件付き UPDATE なので、同時に承認されても片方だけが成功する。
 */
export async function approveUser(
  db: D1Database,
  id: number,
  role: UserRole = 'user',
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE users SET status = 'active', role = ? WHERE id = ? AND status = 'pending'")
    .bind(role, id)
    .run();
  return result.meta.changes > 0;
}

/**
 * パスワードを差し替える。
 *
 * `session_version` を進めて、変更前に発行した Cookie を失効させる（issue #114）。
 * 端末を紛失してパスワードを変えたとき、失った端末のセッションが残らないようにする。
 */
export async function updatePassword(
  db: D1Database,
  pepper: string,
  userId: number,
  password: string,
): Promise<void> {
  const stored = await hashPassword(pepper, password);
  await db
    .prepare('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?')
    .bind(stored, userId)
    .run();
}

// ---- ログイン失敗の回数制限（D1、15分で失効） ----

/** この回数に達したら、期限が切れるまでログインを断る。 */
export const MAX_LOGIN_FAILURES = 8;
/** 同じ IP からの失敗の総上限（メールが違っても数える）。 */
export const MAX_IP_FAILURES = 30;
/** 失敗を数える窓。最後の失敗から15分。 */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** `login_failures.ip` に入れる値の最大長（IPv6 の最長が 45 文字）。 */
const MAX_IP_LENGTH = 45;

/**
 * 記録の単位は「メール + IP」（issue #120）。
 *
 * メール単体だと、第三者が任意のメールで失敗を積むだけで本人を締め出せる。
 * 呼び出し側（`clientIp`）で検証済みだが、ここでも長さと空を潰して
 * 想定外の値で行が増えないようにする。
 */
function failureKey(email: string, ip: string): { email: string; ip: string } {
  const normalized = ip.trim().toLowerCase().slice(0, MAX_IP_LENGTH);
  return { email: normalizeEmail(email), ip: normalized || 'unknown' };
}

/**
 * 期限切れの行は数えない（次の失敗時に 1 へ戻る）。
 * 判定は `expires_at > now` を SQL 側で行うので、期限切れの掃除は不要。
 */
export async function tooManyAttempts(db: D1Database, email: string, ip: string): Promise<boolean> {
  const key = failureKey(email, ip);
  const now = Date.now();
  const row = await db
    .prepare('SELECT count FROM login_failures WHERE email = ? AND ip = ? AND expires_at > ?')
    .bind(key.email, key.ip, now)
    .first<{ count: number }>();
  if ((row?.count ?? 0) >= MAX_LOGIN_FAILURES) return true;
  // IP 単位の総上限。既存の行（メール + IP）の件数を足し合わせるので、専用の表や行は増やさない。
  // IP が上限に達したら 429 を返し、それ以上その IP の記録は増えない。
  const total = await db
    .prepare('SELECT COALESCE(SUM(count), 0) AS n FROM login_failures WHERE ip = ? AND expires_at > ?')
    .bind(key.ip, now)
    .first<{ n: number }>();
  return (total?.n ?? 0) >= MAX_IP_FAILURES;
}

/**
 * 失敗を1つ数える。
 *
 * 「読んで足して書く」を分けると同時試行で取りこぼすので、1文の upsert で加算する。
 * 期限切れの行は count を 1 に戻し、窓を引き直す。
 */
export async function recordFailure(db: D1Database, email: string, ip: string): Promise<void> {
  const key = failureKey(email, ip);
  const now = Date.now();
  const expiresAt = now + FAILURE_WINDOW_MS;
  // 期限切れの行はどのキーのものも残さない（別メールの失敗を繰り返されると増え続けるため）。
  await db.prepare('DELETE FROM login_failures WHERE expires_at <= ?').bind(now).run();
  await db
    .prepare(
      `INSERT INTO login_failures (email, ip, count, expires_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(email, ip) DO UPDATE SET
         count = CASE WHEN login_failures.expires_at < ? THEN 1 ELSE login_failures.count + 1 END,
         expires_at = ?`,
    )
    .bind(key.email, key.ip, expiresAt, now, expiresAt)
    .run();
}

/** ログインに成功したら失敗の記録を消す（その IP の分だけ。他人の失敗は残す）。 */
export async function clearFailures(db: D1Database, email: string, ip: string): Promise<void> {
  const key = failureKey(email, ip);
  await db.prepare('DELETE FROM login_failures WHERE email = ? AND ip = ?').bind(key.email, key.ip).run();
}

// ---- サインアップの制限（issue #122） ----

/** 同じ IP から1時間に作れる「承認待ち」の数。 */
export const MAX_SIGNUPS_PER_IP = 5;
/** 承認待ちの総数の上限（承認画面と D1 容量を守る）。 */
export const MAX_PENDING_USERS = 50;
/** 試行を数える窓。 */
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

/**
 * サインアップを受け付けてよいか。
 *
 * IP ごとの回数と、承認待ちの総数で制限する（issue #122）。未認証で
 * pending を無限に作れると、管理者の承認画面と D1 容量が埋まる。
 * 古い試行はこの時点で捨てる（判定に使わない）。
 */
export async function signupAllowed(
  db: D1Database,
  ip: string,
  now: number = Date.now(),
): Promise<boolean> {
  await db.prepare('DELETE FROM signup_attempts WHERE at <= ?').bind(now - SIGNUP_WINDOW_MS).run();
  const attempts = await db
    .prepare('SELECT COUNT(*) AS n FROM signup_attempts WHERE ip = ? AND at > ?')
    .bind(ip, now - SIGNUP_WINDOW_MS)
    .first<{ n: number }>();
  if ((attempts?.n ?? 0) >= MAX_SIGNUPS_PER_IP) return false;

  const pending = await db
    .prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'")
    .first<{ n: number }>();
  return (pending?.n ?? 0) < MAX_PENDING_USERS;
}

/** 試行を1つ記録する。 */
export async function recordSignupAttempt(db: D1Database, ip: string, now: number = Date.now()): Promise<void> {
  await db.prepare('INSERT INTO signup_attempts (ip, at) VALUES (?, ?)').bind(ip, now).run();
}

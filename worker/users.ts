import type { D1Database } from '@cloudflare/workers-types';

/**
 * パスワードの保存形式。
 *
 * `pbkdf2$sha256$<iterations>$<salt>$<hash>`（salt/hash は base64url）。
 * 反復回数は保存文字列に入れてあるので、後から増やしても既存ユーザーはログインできる
 * （ログイン成功時に新しい回数で保存し直す）。
 *
 * 無料枠は1リクエスト CPU 10ms なので、回数は控えめにする代わりに
 *   - サーバー側の秘密（PASSWORD_PEPPER）をパスワードに前置する
 *   - ログイン失敗を KV で回数制限する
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
 * ユーザーに紐づく資産（画像・発行済み PDF・ログイン失敗カウンタ）を KV から消す。
 * 失敗したキーを返す（残骸を黙って見逃さない）。
 */
export async function deleteUserAssets(
  kv: KVAssetsLike,
  ownerId: number,
  extraKeys: string[] = [],
): Promise<string[]> {
  const failed: string[] = [];
  const keys: string[] = [...extraKeys];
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
 * 方針: ユーザー行・請求書・明細・顧客・品目・設定・KV の画像と発行 PDF を消す。
 * 監査ログは残す（誰がいつ何を消したかの記録なので、削除対象にしない）。
 * 残り1人のときは削除しない（最後の管理者を消さないための最終防衛。呼び出し側でも判定する）。
 *
 * KV を先に消してから D1 を消す。KV が一部失敗しても D1 は消し切り、失敗キーを返す
 * （キーは owner id の接頭辞で決まるので、あとから同じ操作で掃除できる）。
 */
export async function purgeUser(
  db: D1Database,
  kv: KVAssetsLike,
  id: number,
  email: string,
): Promise<(UserDataCounts & { assetsFailed: string[] }) | null> {
  if ((await userCount(db)) <= 1) return null;
  const counts = await userDataCounts(db, id);
  const assetsFailed = await deleteUserAssets(kv, id, [`login-fail:${normalizeEmail(email)}`]);
  await db.batch([
    db
      .prepare('DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE owner_id = ?)')
      .bind(id),
    db.prepare('DELETE FROM invoices WHERE owner_id = ?').bind(id),
    db.prepare('DELETE FROM customers WHERE owner_id = ?').bind(id),
    db.prepare('DELETE FROM items WHERE owner_id = ?').bind(id),
    db.prepare('DELETE FROM user_settings WHERE user_id = ?').bind(id),
    db.prepare('DELETE FROM users WHERE id = ?').bind(id),
  ]);
  return { ...counts, assetsFailed };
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

/** 承認する（pending → active）。ロールも同時に変えられる。 */
export async function approveUser(
  db: D1Database,
  id: number,
  role: UserRole = 'user',
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE users SET status = 'active', role = ? WHERE id = ?")
    .bind(role, id)
    .run();
  return result.meta.changes > 0;
}

/** パスワードを差し替える。 */
export async function updatePassword(
  db: D1Database,
  pepper: string,
  userId: number,
  password: string,
): Promise<void> {
  const stored = await hashPassword(pepper, password);
  await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(stored, userId).run();
}

// ---- ログイン失敗の回数制限（KV、15分で失効） ----

interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export async function tooManyAttempts(kv: KVNamespaceLike, email: string): Promise<boolean> {
  const raw = await kv.get(`login-fail:${normalizeEmail(email)}`);
  return Number(raw ?? 0) >= 8;
}

export async function recordFailure(kv: KVNamespaceLike, email: string): Promise<void> {
  const key = `login-fail:${normalizeEmail(email)}`;
  const current = Number((await kv.get(key)) ?? 0);
  await kv.put(key, String(current + 1), { expirationTtl: 900 });
}

export async function clearFailures(kv: KVNamespaceLike, email: string): Promise<void> {
  await kv.delete(`login-fail:${normalizeEmail(email)}`);
}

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

/** ユーザーを削除する。残り1人のときは削除しない（呼び出し側で判定）。 */
export async function deleteUser(db: D1Database, id: number): Promise<boolean> {
  if ((await userCount(db)) <= 1) return false;
  const result = await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
  return result.meta.changes > 0;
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

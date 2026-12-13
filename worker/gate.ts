import type { Context, Next } from 'hono';
import type { Env } from './env';
import { safeEqual } from './users';

/**
 * 認証の入口。
 *
 * ログイン画面は React 側（`src/pages/SignInPage.tsx`）にあり、ここは API の保護だけを行う。
 *  - 画面（HTML/JS/CSS）は誰でも取得できる（データは API 側で守る）
 *  - `/api/auth/*` は未ログインでも通す（サインイン・初回登録）
 *  - それ以外の `/api/*` は未ログインなら 401
 * Cloudflare Access（TEAM_DOMAIN / POLICY_AUD）を設定した場合はそちらに任せる。
 *
 * 認証の設定が無いまま公開されるのを避けるため、設定不備は 500 にする（fail-closed）。
 * 認証なしで通すのは、明示的な開発モード（ENVIRONMENT=development）かつ localhost のときだけ。
 */

export const SESSION_COOKIE = 'invoice_auth';
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sign(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return toBase64Url(new Uint8Array(signature));
}

function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

/**
 * ログイン中のユーザー。未ログインなら null。
 *
 * Cookie は `expires.id.version.signature` で、署名対象は `v1:expires:id:version`。
 * version（`users.session_version`）を含めることで、パスワード変更・管理者リセットで
 * 発行済みの Cookie を失効させられる（issue #114）。
 */
export async function sessionIdentity(
  c: Context<{ Bindings: Env }>,
): Promise<{ id: number; version: number } | null> {
  const secret = c.env.SESSION_SECRET;
  if (!secret) return null;
  const raw = parseCookies(c.req.header('cookie') ?? null)[SESSION_COOKIE];
  if (!raw) return null;
  const [expires, id, version, signature] = raw.split('.');
  if (!expires || !id || !version || !signature) return null;
  const userId = Number(id);
  const sessionVersion = Number(version);
  if (!Number.isFinite(userId) || userId <= 0) return null;
  if (!Number.isFinite(sessionVersion) || sessionVersion <= 0) return null;
  if (Number(expires) < Date.now()) return null;
  const expected = await sign(`v1:${expires}:${id}:${version}`, secret);
  return safeEqual(expected, signature) ? { id: userId, version: sessionVersion } : null;
}

/** ログイン中のユーザーID。未ログインなら null（版の照合は `gate` が行う）。 */
export async function sessionUserId(c: Context<{ Bindings: Env }>): Promise<number | null> {
  return (await sessionIdentity(c))?.id ?? null;
}

/** セッションCookieの値（`Set-Cookie` にそのまま渡す）。 */
export async function sessionCookie(
  c: Context<{ Bindings: Env }>,
  userId: number,
  version = 1,
): Promise<string> {
  const expires = String(Date.now() + SESSION_MAX_AGE * 1000);
  const signature = await sign(`v1:${expires}:${userId}:${version}`, c.env.SESSION_SECRET ?? '');
  return `${SESSION_COOKIE}=${expires}.${userId}.${version}.${signature}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** ログイン失敗の記録に使うクライアント IP（issue #120）。
 *
 * 本番は Cloudflare Workers なので `CF-Connecting-IP` をそのまま使う。
 * これは Cloudflare が付与する値で、クライアントの指定では上書きできない。
 * `X-Forwarded-For` は詐称できるため見ない（見ると失敗回数の制限を迂回できる）。
 * ヘッダが無い・形式が想定外（ローカル実行を含む）なら 'unknown' に寄せて、
 * 1つの単位にまとめる（キーが無制限に増えないようにする）。
 */
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-f]{0,4}(:[0-9a-f]{0,4}){2,7}$/i;
/** IPv6 の最長は 45 文字。それより長い値は IP ではない。 */
const MAX_IP_LENGTH = 45;

export function clientIp(c: Context<{ Bindings: Env }>): string {
  const header = (c.req.header('cf-connecting-ip') ?? '').trim().toLowerCase();
  if (!header || header.length > MAX_IP_LENGTH) return 'unknown';
  return IPV4.test(header) || IPV6.test(header) ? header : 'unknown';
}

/** 認証なしで通してよいホスト（開発モードのときだけ使う）。 */
const DEV_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isDevHost(c: Context<{ Bindings: Env }>): boolean {
  const host = (c.req.header('host') ?? new URL(c.req.url).host).toLowerCase();
  const name = host.startsWith('[')
    ? host.slice(1, host.indexOf(']'))
    : host.includes('::')
      ? host // ブラケットの無い IPv6（ポートは付かない）
      : (host.split(':')[0] ?? '');
  return DEV_HOSTS.has(name);
}

function configError(c: Context<{ Bindings: Env }>): Response {
  return c.json({ error: '認証の設定が不完全です。管理者に連絡してください。' }, 500);
}

export async function gate(c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> {
  const accessOn = Boolean(c.env.TEAM_DOMAIN && c.env.POLICY_AUD);
  const accessHalf = Boolean(c.env.TEAM_DOMAIN) !== Boolean(c.env.POLICY_AUD);
  const passwordOn = Boolean(c.env.PASSWORD_PEPPER && c.env.SESSION_SECRET);
  const passwordHalf = Boolean(c.env.PASSWORD_PEPPER) !== Boolean(c.env.SESSION_SECRET);

  // Access を使っているなら Access 側の認証に任せる。
  // ただしパスワードログインは受けない（Access の JWT と Cookie が混在する経路を作らない。issue #124）。
  // サインアップは Access 運用でのユーザー登録（承認待ちの作成）に必要なので通す。
  if (accessOn) {
    if (c.req.path === '/api/auth/login') {
      return c.json({ error: 'この環境ではパスワードログインは使えません' }, 403);
    }
    return next();
  }
  // 片方だけ設定されているのは設定不備。データに触れずに落とす。
  if (accessHalf || passwordHalf) return configError(c);

  if (!passwordOn) {
    // 認証の設定が無い。開発モードの localhost だけ通す。
    if (c.env.ENVIRONMENT === 'development' && isDevHost(c)) return next();
    return configError(c);
  }

  const session = await sessionIdentity(c);
  if (!session) return signedOut(c, next, false);

  // 署名が正しくても、削除済みのユーザーは未ログイン扱いにする。
  // パスワード変更などで版が進んでいたら、その Cookie も失効させる（issue #114）。
  const row = await c.env.DB.prepare('SELECT status, session_version FROM users WHERE id = ?')
    .bind(session.id)
    .first<{ status: string; session_version: number }>();
  if (!row) return signedOut(c, next, true);
  if ((row.session_version ?? 1) !== session.version) return signedOut(c, next, true);

  // 承認待ち（pending）のユーザーはログインできてもアプリは使えない。
  if (row.status !== 'active' && isProtectedApiPath(c.req.path)) {
    return c.json({ error: '管理者の承認待ちです。承認されるまでお待ちください。' }, 403);
  }
  return next();
}

/** ログインが要る API（`/api/auth/*` は未ログインでも通す）。 */
function isProtectedApiPath(path: string): boolean {
  return path.startsWith('/api/') && !path.startsWith('/api/auth/');
}

/**
 * 未ログインのときの応答。セッションのユーザーが削除済みなら Cookie も消す。
 * 画面（HTML/JS/CSS）は従来どおり配信し、サインイン画面を出すのは React 側に任せる。
 */
async function signedOut(
  c: Context<{ Bindings: Env }>,
  next: Next,
  clearCookie: boolean,
): Promise<Response | void> {
  if (isProtectedApiPath(c.req.path)) {
    const response = c.json({ error: 'ログインが必要です' }, 401);
    if (clearCookie) response.headers.append('Set-Cookie', clearSessionCookie());
    return response;
  }

  await next();
  if (clearCookie) c.header('Set-Cookie', clearSessionCookie(), { append: true });
}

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

/** ログイン中のユーザーID。未ログインなら null。 */
export async function sessionUserId(c: Context<{ Bindings: Env }>): Promise<number | null> {
  const secret = c.env.SESSION_SECRET;
  if (!secret) return null;
  const raw = parseCookies(c.req.header('cookie') ?? null)[SESSION_COOKIE];
  if (!raw) return null;
  const [expires, id, signature] = raw.split('.');
  if (!expires || !id || !signature) return null;
  const userId = Number(id);
  if (!Number.isFinite(userId) || userId <= 0) return null;
  if (Number(expires) < Date.now()) return null;
  const expected = await sign(`v1:${expires}:${id}`, secret);
  return safeEqual(expected, signature) ? userId : null;
}

/** セッションCookieの値（`Set-Cookie` にそのまま渡す）。 */
export async function sessionCookie(c: Context<{ Bindings: Env }>, userId: number): Promise<string> {
  const expires = String(Date.now() + SESSION_MAX_AGE * 1000);
  const signature = await sign(`v1:${expires}:${userId}`, c.env.SESSION_SECRET ?? '');
  return `${SESSION_COOKIE}=${expires}.${userId}.${signature}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export async function gate(c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> {
  // Access を使っているなら Access 側の認証に任せる。
  if (c.env.TEAM_DOMAIN && c.env.POLICY_AUD) return next();
  // 未設定ならローカル開発とみなして通す。
  if (!c.env.PASSWORD_PEPPER || !c.env.SESSION_SECRET) return next();

  const userId = await sessionUserId(c);
  if (userId) {
    // 承認待ち（pending）のユーザーはログインできてもアプリは使えない。
    const row = await c.env.DB
      .prepare('SELECT status FROM users WHERE id = ?')
      .bind(userId)
      .first<{ status: string }>();
    if (row && row.status !== 'active') {
      const apiPath = c.req.path;
      if (apiPath.startsWith('/api/') && !apiPath.startsWith('/api/auth/')) {
        return c.json({ error: '管理者の承認待ちです。承認されるまでお待ちください。' }, 403);
      }
    }
    return next();
  }

  const path = c.req.path;
  if (path.startsWith('/api/auth/')) return next();
  if (path.startsWith('/api/')) return c.json({ error: 'ログインが必要です' }, 401);

  // 画面のファイルは返す（サインイン画面を出すのは React 側）。
  return next();
}

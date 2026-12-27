import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { app } from '../worker/worker';

/**
 * Cloudflare Access 運用時のユーザー解決（issue #5）を確かめる。
 *
 * 検証済み JWT の email を users.email と突合し、未登録は 403、`kid` 不一致は 401 にする。
 * JWKS は fetch をモックし、JWT は実鍵（WebCrypto）で署名する。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const TEAM_DOMAIN = 'https://example.cloudflareaccess.com';
/** 壊れた JWKS を返す別ドメイン（鍵キャッシュをドメインで分けるため）。 */
const BROKEN_TEAM_DOMAIN = 'https://broken.cloudflareaccess.com';
/** 鍵ローテーションの確認用（鍵キャッシュをドメインで分ける）。 */
const ROTATE_TEAM_DOMAIN = 'https://rotate.cloudflareaccess.com';
const ROTATE_KID_A = 'rotate-a';
const ROTATE_KID_B = 'rotate-b';
const AUDIENCE = 'test-audience';
const SESSION_SECRET = 'test-session-secret';
const KID = 'test-kid';
const OTHER_KID = 'other-kid';

type SQLValue = string | number | bigint | null | Uint8Array;

function d1(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: SQLValue[]) => ({
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => {
      const result = db.prepare(sql).run(...values);
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return { prepare: (sql: string) => statement(sql, []) } as unknown as D1Database;
}

function base64url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let privateKey: CryptoKey;
let rotatePrivateKey: CryptoKey;
let publicJwk: Record<string, unknown>;
let rotateJwkB: Record<string, unknown>;
/** ドメインごとの JWKS（テストから差し替える）。 */
const jwksByDomain: Record<string, unknown[]> = {};

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  privateKey = pair.privateKey;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  publicJwk = { ...jwk, kid: KID, alg: 'RS256' };
  jwksByDomain[TEAM_DOMAIN] = [publicJwk];
  jwksByDomain[ROTATE_TEAM_DOMAIN] = [{ ...jwk, kid: ROTATE_KID_A, alg: 'RS256' }];
  const rotatePair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  rotatePrivateKey = rotatePair.privateKey;
  rotateJwkB = { ...(await crypto.subtle.exportKey('jwk', rotatePair.publicKey)), kid: ROTATE_KID_B, alg: 'RS256' };
  // kty が RSA でない鍵と、n が無い（importKey が例外を投げる）鍵。
  // どちらも 500 にせず 401 にする。
  jwksByDomain[BROKEN_TEAM_DOMAIN] = [
    { kid: KID, kty: 'EC', n: 'AQAB', e: 'AQAB', alg: 'RS256' },
    { kid: OTHER_KID, kty: 'RSA', e: 'AQAB', alg: 'RS256' },
  ];

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const [domain, keys] of Object.entries(jwksByDomain)) {
      if (url === `${domain}/cdn-cgi/access/certs`) {
        return new Response(JSON.stringify({ keys }), { headers: { 'Content-Type': 'application/json' } });
      }
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

interface TokenOptions {
  email?: string;
  kid?: string;
  expiresIn?: number;
  audience?: string;
  teamDomain?: string;
  /** payload の上書き。`undefined` を渡すとそのクレームを落とす（必須クレームの検証用）。 */
  claims?: Record<string, unknown>;
  /** 署名に使う秘密鍵（省略時は最初の鍵）。 */
  key?: CryptoKey;
}

async function accessToken(options: TokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: options.kid ?? KID, typ: 'JWT' };
  const payload = {
    aud: options.audience ?? AUDIENCE,
    iss: options.teamDomain ?? TEAM_DOMAIN,
    iat: now - 10,
    nbf: now - 10,
    exp: now + (options.expiresIn ?? 600),
    email: options.email ?? 'a@example.com',
    ...options.claims,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    options.key ?? privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

let dir = '';
let db: DatabaseSync;
let database: D1Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-access-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function addUser(email: string, status: 'active' | 'pending' = 'active', role: 'admin' | 'user' = 'user'): number {
  const result = db
    .prepare(
      "INSERT INTO users (email, salt, password_hash, created_at, role, status) VALUES (?, 'pbkdf2', 'x', ?, ?, ?)",
    )
    .run(email, new Date().toISOString(), role, status);
  return Number(result.lastInsertRowid);
}

function accessEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: database,
    ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    ENVIRONMENT: 'production',
    TEAM_DOMAIN,
    POLICY_AUD: AUDIENCE,
    SESSION_SECRET,
    ...overrides,
  } as unknown as Env;
}

async function cookieFor(userId: number): Promise<string> {
  const dummy = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  return (await sessionCookie(dummy, userId)).split(';')[0] ?? '';
}

function get(path: string, env: Env, token?: string, cookie?: string) {
  const headers: Record<string, string> = {};
  if (token) headers['Cf-Access-Jwt-Assertion'] = token;
  if (cookie) headers.Cookie = cookie;
  return app.request(`https://invoice.example.com${path}`, { headers }, env);
}

describe('Access のユーザー解決', () => {
  it('JWT の email ごとに別のユーザーとして扱う', async () => {
    addUser('a@example.com', 'active', 'admin');
    addUser('b@example.com', 'active', 'user');
    const env = accessEnv();

    const a = await get('/api/account', env, await accessToken({ email: 'a@example.com' }));
    expect(a.status).toBe(200);
    expect(await a.json()).toMatchObject({ email: 'a@example.com', role: 'admin' });

    const b = await get('/api/account', env, await accessToken({ email: 'b@example.com' }));
    expect(b.status).toBe(200);
    expect(await b.json()).toMatchObject({ email: 'b@example.com', role: 'user' });
  });

  it('大文字・前後空白のある email でも突合できる', async () => {
    addUser('mixed@example.com');
    const response = await get('/api/account', accessEnv(), await accessToken({ email: ' Mixed@Example.com ' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ email: 'mixed@example.com' });
  });

  it('未登録のメールは 403（先頭ユーザーへフォールバックしない）', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ email: 'stranger@example.com' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('登録されていません') });
  });

  it('承認待ち（pending）のユーザーは 403', async () => {
    addUser('waiting@example.com', 'pending');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ email: 'waiting@example.com' }));
    expect(response.status).toBe(403);
  });

  it('Access 有効時はパスワードログインを受けない（#124）', async () => {
    addUser('login@example.com', 'active');
    const token = await accessToken({ email: 'login@example.com' });

    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'login@example.com', password: 'whatever' }),
      },
      accessEnv(),
    );

    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toContain('パスワードログイン');
  });

  it('承認待ち（pending）は /assets も取得できない（#124）', async () => {
    addUser('pending@example.com', 'pending');
    const token = await accessToken({ email: 'pending@example.com' });

    const response = await get('/assets/logo.png', accessEnv(), token);

    expect(response.status).toBe(403);
  });

  it('承認済み（active）は /assets を取得できる（#124）', async () => {
    addUser('active@example.com', 'active');
    const token = await accessToken({ email: 'active@example.com' });

    // KV に無いので Static Assets へフォールバックする（401/403 にならない）。
    const response = await get('/assets/logo.png', accessEnv(), token);

    expect(response.status).toBe(200);
  });

  it('JWT が無ければ 401', async () => {
    addUser('a@example.com');
    expect((await get('/api/invoices', accessEnv())).status).toBe(401);
  });

  it('kid が JWKS に無い JWT は 401', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ kid: OTHER_KID }));
    expect(response.status).toBe(401);
  });

  it('期限切れの JWT は 401', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ expiresIn: -60 }));
    expect(response.status).toBe(401);
  });

  it('audience が違う JWT は 401', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ audience: 'another-aud' }));
    expect(response.status).toBe(401);
  });

  it('exp が無い JWT は 401（必須クレーム、issue #45）', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ claims: { exp: undefined } }));
    expect(response.status).toBe(401);
  });

  it('exp が数値でない JWT は 401', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ claims: { exp: '2030-01-01T00:00:00Z' } }));
    expect(response.status).toBe(401);
  });

  it('iss が無い JWT は 401', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ claims: { iss: undefined } }));
    expect(response.status).toBe(401);
  });

  it('iss が team domain と違う JWT は 401', async () => {
    addUser('a@example.com');
    const response = await get(
      '/api/invoices',
      accessEnv(),
      await accessToken({ claims: { iss: 'https://someone-else.cloudflareaccess.com' } }),
    );
    expect(response.status).toBe(401);
  });

  it('nbf が数値でない JWT は 401', async () => {
    addUser('a@example.com');
    const response = await get('/api/invoices', accessEnv(), await accessToken({ claims: { nbf: 'soon' } }));
    expect(response.status).toBe(401);
  });

  it('壊れた JWK（kty が RSA でない）でも 500 にせず 401', async () => {
    addUser('a@example.com');
    const env = accessEnv({ TEAM_DOMAIN: BROKEN_TEAM_DOMAIN });
    const response = await get('/api/invoices', env, await accessToken({ teamDomain: BROKEN_TEAM_DOMAIN }));
    expect(response.status).toBe(401);
  });

  it('壊れた JWK（n が無い）でも 500 にせず 401', async () => {
    addUser('a@example.com');
    const env = accessEnv({ TEAM_DOMAIN: BROKEN_TEAM_DOMAIN });
    const response = await get(
      '/api/invoices',
      env,
      await accessToken({ teamDomain: BROKEN_TEAM_DOMAIN, kid: OTHER_KID }),
    );
    expect(response.status).toBe(401);
  });

  it('Cookie セッションは Access より優先される（同時にある場合は Cookie のユーザー）', async () => {
    addUser('access@example.com', 'active', 'admin');
    const cookieUserId = addUser('cookie@example.com', 'active', 'user');
    const response = await get(
      '/api/account',
      accessEnv(),
      await accessToken({ email: 'access@example.com' }),
      await cookieFor(cookieUserId),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ email: 'cookie@example.com' });
  });

  it('/api/auth/status は Access のユーザーを signedIn として返す', async () => {
    addUser('a@example.com', 'active', 'admin');
    const response = await get('/api/auth/status', accessEnv(), await accessToken({ email: 'a@example.com' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ signedIn: true, email: 'a@example.com', access: true });
  });

  it('JWKS のキャッシュ中に鍵が切り替わっても、新しい kid の JWT は再取得して通す', async () => {
    addUser('rotate@example.com');
    const env = accessEnv({ TEAM_DOMAIN: ROTATE_TEAM_DOMAIN });
    // 古い鍵でキャッシュを温める。
    const first = await get(
      '/api/account',
      env,
      await accessToken({ email: 'rotate@example.com', teamDomain: ROTATE_TEAM_DOMAIN, kid: ROTATE_KID_A }),
    );
    expect(first.status).toBe(200);

    // 鍵ローテーション: 新しい鍵が JWKS に追加される。
    jwksByDomain[ROTATE_TEAM_DOMAIN] = [
      { ...publicJwk, kid: ROTATE_KID_A },
      rotateJwkB,
    ];
    const second = await get(
      '/api/account',
      env,
      await accessToken({
        email: 'rotate@example.com',
        teamDomain: ROTATE_TEAM_DOMAIN,
        kid: ROTATE_KID_B,
        key: rotatePrivateKey,
      }),
    );
    expect(second.status).toBe(200);
  });

  it('Cookie のユーザーが削除済みなら Access にフォールバックしない', async () => {
    addUser('access@example.com');
    const response = await get('/api/account', accessEnv(), await accessToken({ email: 'access@example.com' }), await cookieFor(999));
    expect(response.status).toBe(401);
  });
});

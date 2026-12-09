import type { Context } from 'hono';
import { describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { SESSION_COOKIE, sessionCookie } from '../worker/gate';
import { app } from '../worker/worker';

/**
 * 入口（`worker/gate.ts`）の認証と、削除済みユーザーのセッション失効を確かめる。
 * DB は SQL を見て最小限の行を返す偽物。認証の分岐だけを見たいので、他のクエリは来ない前提。
 */

const SESSION_SECRET = 'test-session-secret';
const PASSWORD_PEPPER = 'test-pepper';
const ACCESS_TEAM_DOMAIN = 'https://example.cloudflareaccess.com';
const ACCESS_AUD = 'test-audience';

interface FakeUser {
  id: number;
  status: 'active' | 'pending';
}

function firstRow(sql: string, args: unknown[], users: FakeUser[]) {
  if (/FROM users WHERE id = \?/.test(sql)) {
    const id = Number(args[0]);
    const user = users.find((candidate) => candidate.id === id);
    if (!user) return null;
    if (/SELECT status/.test(sql)) return { status: user.status };
    if (/SELECT id, status/.test(sql)) return { id: user.id, status: user.status };
    if (/SELECT id, email/.test(sql)) {
      return { id: user.id, email: `user${user.id}@example.com`, created_at: '2026-01-01', role: 'admin', status: user.status };
    }
    return { id: user.id };
  }
  if (/COUNT\(\*\)/.test(sql)) return { count: users.length };
  if (/FROM users ORDER BY id LIMIT 1/.test(sql)) return users[0] ? { id: users[0].id } : null;
  throw new Error(`unexpected query: ${sql}`);
}

function statement(sql: string, users: FakeUser[], args: unknown[] = []) {
  return {
    bind: (...bound: unknown[]) => statement(sql, users, bound),
    first: async () => firstRow(sql, args, users),
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 0 } }),
  };
}

function fakeEnv(overrides: Partial<Env>, users: FakeUser[] = []): Env {
  return {
    DB: { prepare: (sql: string) => statement(sql, users) },
    ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    ...overrides,
  } as unknown as Env;
}

const PASSWORD_ENV = { PASSWORD_PEPPER, SESSION_SECRET } satisfies Partial<Env>;

/** 署名付き Cookie の `name=value` 部分（リクエストの Cookie ヘッダ用）。 */
async function cookieFor(userId: number): Promise<string> {
  const dummy = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  const setCookie = await sessionCookie(dummy, userId);
  return setCookie.split(';')[0] ?? '';
}

function get(path: string, env: Env, cookie?: string) {
  return app.request(path, { headers: cookie ? { Cookie: cookie } : {} }, env);
}

describe('認証設定の不備は fail-closed', () => {
  it('秘密なし・本番は API を 500 で止める', async () => {
    const response = await get('https://invoice.example.com/api/invoices', fakeEnv({ ENVIRONMENT: 'production' }));
    expect(response.status).toBe(500);
  });

  it('ENVIRONMENT 未設定でも秘密なしなら 500', async () => {
    const response = await get('http://127.0.0.1/api/invoices', fakeEnv({}));
    expect(response.status).toBe(500);
  });

  it('開発モードの localhost は認証なしで通す', async () => {
    const env = fakeEnv({ ENVIRONMENT: 'development' }, [{ id: 1, status: 'active' }]);
    for (const host of ['http://127.0.0.1/api/auth/status', 'http://localhost:8787/api/auth/status']) {
      const response = await get(host, env);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ hasUser: true, signedIn: false });
    }
  });

  it('開発モードでも localhost 以外は通さない', async () => {
    const env = fakeEnv({ ENVIRONMENT: 'development' }, [{ id: 1, status: 'active' }]);
    const response = await get('https://invoice.example.com/api/auth/status', env);
    expect(response.status).toBe(500);
  });

  it('Access の設定が片方だけなら 500', async () => {
    const response = await get(
      'https://invoice.example.com/api/auth/status',
      fakeEnv({ ENVIRONMENT: 'production', TEAM_DOMAIN: ACCESS_TEAM_DOMAIN }),
    );
    expect(response.status).toBe(500);
  });

  it('パスワード設定が片方だけなら 500', async () => {
    const response = await get(
      'https://invoice.example.com/api/auth/status',
      fakeEnv({ ENVIRONMENT: 'production', PASSWORD_PEPPER }),
    );
    expect(response.status).toBe(500);
  });
});

describe('ログイン状態', () => {
  it('承認済みのユーザーは自分のアカウントを取得できる', async () => {
    const env = fakeEnv({ ...PASSWORD_ENV }, [{ id: 7, status: 'active' }]);
    const response = await get('https://invoice.example.com/api/account', env, await cookieFor(7));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ email: 'user7@example.com', role: 'admin' });
  });

  it('未ログインでもログイン画面用の /api/auth/status は 200、他の API は 401', async () => {
    const env = fakeEnv({ ...PASSWORD_ENV }, [{ id: 1, status: 'active' }]);
    expect((await get('https://invoice.example.com/api/auth/status', env)).status).toBe(200);
    expect((await get('https://invoice.example.com/api/invoices', env)).status).toBe(401);
  });

  it('承認待ち（pending）のユーザーは API が 403', async () => {
    const env = fakeEnv({ ...PASSWORD_ENV }, [{ id: 7, status: 'pending' }]);
    const response = await get('https://invoice.example.com/api/invoices', env, await cookieFor(7));
    expect(response.status).toBe(403);
  });

  it('有効な Cookie でも users 行が無ければ未ログイン扱い（Cookie も消す）', async () => {
    const env = fakeEnv({ ...PASSWORD_ENV }, []);
    const response = await get('https://invoice.example.com/api/invoices', env, await cookieFor(7));
    expect(response.status).toBe(401);
    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${SESSION_COOKIE}=;`);
    expect(setCookie).toContain('Max-Age=0');
  });

  it('削除済みユーザーでも画面（HTML）は配信する', async () => {
    const env = fakeEnv({ ...PASSWORD_ENV }, []);
    const response = await get('https://invoice.example.com/', env, await cookieFor(7));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('app');
    expect(response.headers.get('set-cookie') ?? '').toContain('Max-Age=0');
  });

  it('Access の設定が揃っていれば gate は Access に任せる', async () => {
    // Access の JWT は付かないので、後段の verifyAccess が 401 にする（gate は 500 を返さない）。
    const env = fakeEnv({ ENVIRONMENT: 'production', TEAM_DOMAIN: ACCESS_TEAM_DOMAIN, POLICY_AUD: ACCESS_AUD });
    expect((await get('https://invoice.example.com/api/invoices', env)).status).toBe(401);
  });
});

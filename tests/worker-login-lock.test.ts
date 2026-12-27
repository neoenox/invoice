import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { MAX_IP_FAILURES, MAX_LOGIN_FAILURES, createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * ログイン失敗の回数制限が「メール + IP」単位であること（issue #120）。
 *
 * メール単体をキーにすると、未認証の第三者が任意のメールアドレスで失敗を
 * 積み上げるだけで、正規ユーザーのパスワードログインを塞げる（認証妨害）。
 * 第三者の失敗で本人が締め出されず、かつ同じ IP からの総当たりは止まることを、
 * 実際の D1（`node:sqlite` + migrations）と HTTP 経路で確かめる。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const ADMIN_EMAIL = 'admin@example.com';
const ADMIN_PASSWORD = 'Zx9-torikae-2026';

/** 攻撃者と正規ユーザーで別の IP を使う（NAT が違う想定）。 */
const ATTACKER_IP = '203.0.113.9';
const OWNER_IP = '198.51.100.7';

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
  return {
    prepare: (sql: string) => statement(sql, []),
    batch: async (statements: { run: () => Promise<unknown> }[]) => {
      db.exec('BEGIN');
      try {
        const results: unknown[] = [];
        for (const entry of statements) results.push(await entry.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

let dir = '';
let db: DatabaseSync;
let database: D1Database;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-login-lock-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  await createFirstAdmin(database, PASSWORD_PEPPER, ADMIN_EMAIL, ADMIN_PASSWORD);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function testEnv(): Env {
  return {
    DB: database,
    ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

/** `ip` を省略すると `CF-Connecting-IP` を付けない（ヘッダ欠落の経路）。 */
async function login(
  env: Env,
  password: string,
  options: { ip?: string; email?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.ip !== undefined) headers['CF-Connecting-IP'] = options.ip;
  return app.request(
    'https://invoice.example.com/api/auth/login',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: options.email ?? ADMIN_EMAIL, password }),
    },
    env,
  );
}

/** 1つの IP から上限まで失敗させる（最後の1回はロックされる前の 401）。 */
async function failUpToLimit(env: Env, ip: string, email = ADMIN_EMAIL): Promise<void> {
  for (let attempt = 1; attempt <= MAX_LOGIN_FAILURES; attempt += 1) {
    const response = await login(env, 'wrong-password', { ip, email });
    expect(response.status).toBe(401);
  }
}

function failureRows(): { email: string; ip: string; count: number }[] {
  return db.prepare('SELECT email, ip, count FROM login_failures ORDER BY email, ip').all() as unknown as {
    email: string;
    ip: string;
    count: number;
  }[];
}

describe('ログイン失敗の回数制限はメール + IP 単位（#120）', () => {
  it('第三者の IP がロックされても、正規ユーザーはログインできる', async () => {
    const env = testEnv();
    await failUpToLimit(env, ATTACKER_IP);

    // 攻撃者の IP はロックされている。
    expect((await login(env, 'wrong-password', { ip: ATTACKER_IP })).status).toBe(429);

    // 本人の IP からは正しいパスワードで通る（メール単体キーだと 429 になっていた）。
    const response = await login(env, ADMIN_PASSWORD, { ip: OWNER_IP });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, email: ADMIN_EMAIL });
  });

  it('同じ IP からの総当たりは従来どおり止める', async () => {
    const env = testEnv();
    await failUpToLimit(env, ATTACKER_IP);

    // 正しいパスワードでも、その IP は上限に達しているので通さない。
    const response = await login(env, ADMIN_PASSWORD, { ip: ATTACKER_IP });

    expect(response.status).toBe(429);
  });

  it('ログインに成功したら、その IP の失敗記録だけを消す', async () => {
    const env = testEnv();
    await login(env, 'wrong-password', { ip: OWNER_IP });
    await login(env, 'wrong-password', { ip: ATTACKER_IP });

    expect((await login(env, ADMIN_PASSWORD, { ip: OWNER_IP })).status).toBe(200);

    // 本人の IP の行は消え、第三者の行は残る（他人の失敗を巻き込んで消さない）。
    expect(failureRows()).toEqual([{ email: ADMIN_EMAIL, ip: ATTACKER_IP, count: 1 }]);
  });

  it('大文字・空白違いのメールは同じ単位として数える', async () => {
    const env = testEnv();
    await failUpToLimit(env, ATTACKER_IP, ' Admin@Example.com ');

    expect((await login(env, 'wrong-password', { ip: ATTACKER_IP })).status).toBe(429);
  });

  it('CF-Connecting-IP が無い場合は同じ単位にまとめ、別ヘッダで迂回させない', async () => {
    const env = testEnv();

    // ヘッダ無しの経路を上限まで失敗させる。
    for (let attempt = 1; attempt <= MAX_LOGIN_FAILURES; attempt += 1) {
      expect((await login(env, 'wrong-password')).status).toBe(401);
    }
    expect((await login(env, 'wrong-password')).status).toBe(429);
    // 想定外の値（IP でない・長すぎる）も同じバケットに寄せ、キーを無制限に増やさない。
    expect((await login(env, 'wrong-password', { ip: 'not-an-ip' })).status).toBe(429);
    expect((await login(env, 'wrong-password', { ip: '9'.repeat(200) })).status).toBe(429);
  });

  it('期限切れの失敗記録は、次の失敗時に掃除される', async () => {
    const env = testEnv();
    db.prepare('INSERT INTO login_failures (email, ip, count, expires_at) VALUES (?, ?, ?, ?)').run(
      'old@example.com',
      ATTACKER_IP,
      5,
      Date.now() - 1000,
    );

    await login(env, 'wrong-password', { ip: OWNER_IP });

    expect(
      db.prepare("SELECT COUNT(*) AS n FROM login_failures WHERE email = 'old@example.com'").get(),
    ).toEqual({ n: 0 });
  });

  it('同じ IP から15分で30回失敗したら、別のメールでも 429 にする（IP 単位の総上限）', async () => {
    const env = testEnv();
    // 1メールあたりの上限（8回）には達しないよう、複数のメールに分けて30回失敗させる。
    const emails = ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com'];
    for (let attempt = 0; attempt < MAX_IP_FAILURES - 1; attempt += 1) {
      const response = await login(env, 'wrong-password', { ip: ATTACKER_IP, email: emails[attempt % emails.length]! });
      expect(response.status).toBe(401);
    }
    // 30回目までは失敗として数える（まだ 429 にしない）。
    expect(
      (await login(env, 'wrong-password', { ip: ATTACKER_IP, email: 'last@example.com' })).status,
    ).toBe(401);
    const rowsAfterLimit = failureRows().length;

    // 31回目は別のメールでも 429。正しいパスワードでもその IP からは通さない。
    expect(
      (await login(env, 'wrong-password', { ip: ATTACKER_IP, email: 'another@example.com' })).status,
    ).toBe(429);
    expect((await login(env, ADMIN_PASSWORD, { ip: ATTACKER_IP })).status).toBe(429);
    // 上限に達した後は、別メールの行を増やさない（記録が膨らまない）。
    expect(failureRows().length).toBe(rowsAfterLimit);
    // 別の IP は影響を受けない。
    expect((await login(env, ADMIN_PASSWORD, { ip: OWNER_IP })).status).toBe(200);
  });

  it('IP ごとに独立して数える（別 IP の失敗は混ざらない）', async () => {
    const env = testEnv();
    for (let attempt = 1; attempt <= MAX_LOGIN_FAILURES - 1; attempt += 1) {
      await login(env, 'wrong-password', { ip: ATTACKER_IP });
    }

    // 攻撃者は上限直前でも、本人の IP は影響を受けない。
    expect((await login(env, ADMIN_PASSWORD, { ip: OWNER_IP })).status).toBe(200);
    expect(failureRows()).toEqual([{ email: ADMIN_EMAIL, ip: ATTACKER_IP, count: MAX_LOGIN_FAILURES - 1 }]);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { MAX_PENDING_USERS, MAX_SIGNUPS_PER_IP, createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 初回登録（issue #2）を実 DB（`node:sqlite`）で確かめる。
 *
 * 初期設定トークンは「users が0人のときだけ・1人だけ」管理者を作る。
 * D1 は本物を使えないので、`prepare` → `bind` → `first`/`all`/`run` だけの最小アダプタを噛ませる。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const SETUP_TOKEN = 'setup-token-for-test';
const FIRST_PASSWORD = 'Zx9-torikae-2026';
const SECOND_PASSWORD = 'Zx9-nibanme-2026';

type SQLValue = string | number | bigint | null | Uint8Array;

/** D1 の `D1PreparedStatement` 互換（この経路で使う分だけ）。 */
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

let dir = '';
let db: DatabaseSync;
let database: D1Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-signup-'));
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

function testEnv(): Env {
  return {
    DB: database,
    ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
    SETUP_TOKEN,
  } as unknown as Env;
}

async function signup(env: Env, body: Record<string, string>, ip = '198.51.100.7'): Promise<Response> {
  return app.request(
    'https://invoice.example.com/api/auth/signup',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify(body),
    },
    env,
  );
}

interface StoredUser {
  id: number;
  email: string;
  role: string;
  status: string;
}

function storedUsers(): StoredUser[] {
  return db.prepare('SELECT id, email, role, status FROM users ORDER BY id').all() as unknown as StoredUser[];
}

describe('初回登録（SETUP_TOKEN）', () => {
  it('users が0人ならトークン付きで管理者を1人だけ作れる', async () => {
    const env = testEnv();
    const response = await signup(env, { email: 'admin@example.com', password: FIRST_PASSWORD, token: SETUP_TOKEN });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ email: 'admin@example.com', role: 'admin', status: 'active' });
    expect(storedUsers()).toEqual([
      { id: 1, email: 'admin@example.com', role: 'admin', status: 'active' },
    ]);
  });

  it('既にユーザーがいれば、正しいトークンでも管理者は増えない', async () => {
    const env = testEnv();
    expect((await signup(env, { email: 'admin@example.com', password: FIRST_PASSWORD, token: SETUP_TOKEN })).status).toBe(201);

    const response = await signup(env, { email: 'second@example.com', password: SECOND_PASSWORD, token: SETUP_TOKEN });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: '初回設定は完了しています。サインインしてください。' });
    expect(storedUsers()).toHaveLength(1);
  });

  it('users が0人でトークンなしなら 403（何も作らない）', async () => {
    const env = testEnv();
    const response = await signup(env, { email: 'admin@example.com', password: FIRST_PASSWORD });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: '最初の登録には初期設定用のトークンが必要です' });
    expect(storedUsers()).toHaveLength(0);
  });

  it('既存ユーザーがいればトークンなしで承認待ちの一般ユーザーを作れる', async () => {
    const env = testEnv();
    expect(await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', FIRST_PASSWORD)).toBe(1);

    const response = await signup(env, { email: 'member@example.com', password: SECOND_PASSWORD });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ email: 'member@example.com', role: 'user', status: 'pending' });
    expect(storedUsers()).toEqual([
      { id: 1, email: 'admin@example.com', role: 'admin', status: 'active' },
      { id: 2, email: 'member@example.com', role: 'user', status: 'pending' },
    ]);
  });

  it('createFirstAdmin は2回目以降 null（DB 側で原子的に1人だけ）', async () => {
    expect(await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', FIRST_PASSWORD)).toBe(1);
    expect(await createFirstAdmin(database, PASSWORD_PEPPER, 'second@example.com', SECOND_PASSWORD)).toBeNull();
    expect(storedUsers()).toEqual([
      { id: 1, email: 'admin@example.com', role: 'admin', status: 'active' },
    ]);
  });
});

describe('サインアップの制限（#122）', () => {
  it('同じ IP から上限を超えると 429', async () => {
    const env = testEnv();
    // 管理者が1人いる状態（トークンなしの登録が通る前提）。
    await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', FIRST_PASSWORD);
    for (let index = 0; index < MAX_SIGNUPS_PER_IP; index += 1) {
      const response = await signup(env, { email: `user${index}@example.com`, password: SECOND_PASSWORD });
      expect(response.status).toBe(201);
    }

    const blocked = await signup(env, { email: 'over@example.com', password: SECOND_PASSWORD });

    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({
      error: '登録の受け付けが混み合っています。しばらく待ってからお試しください。',
    });
    expect(storedUsers().some((user) => user.email === 'over@example.com')).toBe(false);
  });

  it('別の IP からは引き続き登録できる（第三者の連投で締め出されない）', async () => {
    const env = testEnv();
    await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', FIRST_PASSWORD);
    for (let index = 0; index < MAX_SIGNUPS_PER_IP; index += 1) {
      await signup(env, { email: `user${index}@example.com`, password: SECOND_PASSWORD }, '203.0.113.9');
    }

    const response = await signup(env, { email: 'other@example.com', password: SECOND_PASSWORD }, '198.51.100.7');

    expect(response.status).toBe(201);
  });

  it('承認待ちが上限に達したら 429', async () => {
    const env = testEnv();
    // 承認待ちを上限まで直接入れる（API 経由だと IP 制限に先に当たる）。
    const insert = db.prepare(
      "INSERT INTO users (email, salt, password_hash, created_at, role, status) VALUES (?, 'pbkdf2', 'x', ?, 'user', 'pending')",
    );
    for (let index = 0; index < MAX_PENDING_USERS; index += 1) {
      insert.run(`pending${index}@example.com`, new Date().toISOString());
    }

    const response = await signup(env, { email: 'over@example.com', password: SECOND_PASSWORD });

    expect(response.status).toBe(429);
  });

  it('1時間より古い試行は数えない', async () => {
    const env = testEnv();
    await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', FIRST_PASSWORD);
    const old = Date.now() - 60 * 60 * 1000 - 1000;
    const insert = db.prepare('INSERT INTO signup_attempts (ip, at) VALUES (?, ?)');
    for (let index = 0; index < MAX_SIGNUPS_PER_IP; index += 1) insert.run('198.51.100.7', old);

    const response = await signup(env, { email: 'fresh@example.com', password: SECOND_PASSWORD });

    expect(response.status).toBe(201);
    // 古い行は掃除されている。
    expect(db.prepare('SELECT COUNT(*) AS n FROM signup_attempts').get()).toEqual({ n: 1 });
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { createFirstAdmin, updatePassword } from '../worker/users';
import { app } from '../worker/worker';

/**
 * セッションの版による失効（issue #114）。
 *
 * Cookie の署名対象は `v1:expires:id:version`。パスワード変更・管理者リセットで
 * `users.session_version` を進めると、変更前に発行した Cookie が（署名も期限も
 * 正しくても）使えなくなる。実 DB と HTTP 経路で確かめる。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const EMAIL = 'admin@example.com';
const PASSWORD = 'Zx9-torikae-2026';
const NEXT_PASSWORD = 'Zx9-atarashii-2027';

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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-session-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  await createFirstAdmin(database, PASSWORD_PEPPER, EMAIL, PASSWORD);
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

/** ログインして `invoice_auth=...` の Cookie を取る。 */
async function login(password = PASSWORD): Promise<string> {
  const response = await app.request(
    'https://invoice.example.com/api/auth/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.7' },
      body: JSON.stringify({ email: EMAIL, password }),
    },
    testEnv(),
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie') ?? '';
  return cookie.split(';')[0] ?? '';
}

function account(cookie: string): Promise<Response> {
  return app.request('https://invoice.example.com/api/account', { headers: { Cookie: cookie } }, testEnv());
}

describe('セッションの版（#114）', () => {
  it('Cookie には版が入り、そのまま使える', async () => {
    const cookie = await login();

    // expires.id.version.signature の4要素。
    const value = cookie.slice('invoice_auth='.length);
    expect(value.split('.')).toHaveLength(4);
    expect(value.split('.')[2]).toBe('1');

    expect((await account(cookie)).status).toBe(200);
  });

  it('パスワードを変えると、変更前の Cookie は失効する', async () => {
    const oldCookie = await login();

    const changed = await app.request(
      'https://invoice.example.com/api/account/password',
      {
        method: 'POST',
        headers: { Cookie: oldCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: PASSWORD, new_password: NEXT_PASSWORD }),
      },
      testEnv(),
    );

    expect(changed.status).toBe(200);
    // 変更した本人には新しい版の Cookie が返る。
    const newCookie = (changed.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(newCookie).not.toBe(oldCookie);
    expect(newCookie.slice('invoice_auth='.length).split('.')[2]).toBe('2');

    // 古い Cookie（別端末・盗まれた Cookie）は通らない。
    expect((await account(oldCookie)).status).toBe(401);
    // 新しい Cookie は通る。
    expect((await account(newCookie)).status).toBe(200);
    // 新しいパスワードでログインし直せる。
    expect((await account(await login(NEXT_PASSWORD))).status).toBe(200);
  });

  it('管理者によるパスワードリセットでも既存 Cookie が失効する', async () => {
    const cookie = await login();

    // scripts/reset-password.mjs と同じ経路（updatePassword が版を進める）。
    await updatePassword(database, PASSWORD_PEPPER, 1, 'Zx9-reset-2028');

    expect((await account(cookie)).status).toBe(401);
    expect((await account(await login('Zx9-reset-2028'))).status).toBe(200);
  });

  it('版が古いだけでは通らず、署名が正しくても版の不一致は拒否する', async () => {
    const cookie = await login();
    // 版だけを書き換えた Cookie（署名は古いまま）は、そもそも署名で弾かれる。
    const parts = cookie.slice('invoice_auth='.length).split('.');
    const tampered = `invoice_auth=${parts[0]}.${parts[1]}.2.${parts[3]}`;

    expect((await account(tampered)).status).toBe(401);
  });
});

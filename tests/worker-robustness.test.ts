import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import {
  clearFailures,
  createUser,
  recordFailure,
  tooManyAttempts,
} from '../worker/users';
import { app } from '../worker/worker';

/**
 * バックエンドの堅牢性（issue #44 / #46 / #47）。
 *
 * - #44: ログイン失敗の回数を D1 の upsert で原子的に数える（KV の GET→PUT は取りこぼす）
 * - #46: 300 行を超える明細は黙って切り捨てず 400 にする
 * - #47: 本文はサイズ上限を超えた時点で読むのをやめ、413 にする
 *
 * DB は本物の SQLite に migrations を適用して検証する。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
/** `worker/worker.ts` の MAX_BODY_BYTES と同じ（1MB）。 */
const MAX_BODY_BYTES = 1024 * 1024;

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

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-robustness-'));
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

function addUser(email: string, role: 'admin' | 'user' = 'user'): number {
  const result = db
    .prepare("INSERT INTO users (email, salt, password_hash, created_at, role, status) VALUES (?, 'pbkdf2', 'x', ?, ?, 'active')")
    .run(email, new Date().toISOString(), role);
  return Number(result.lastInsertRowid);
}

function env(): Env {
  return {
    DB: database,
    ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

async function cookieFor(userId: number): Promise<string> {
  const dummy = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  return (await sessionCookie(dummy, userId)).split(';')[0] ?? '';
}

async function send(
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  urlPath: string,
  userId: number,
  body?: unknown,
): Promise<Response> {
  return app.request(
    `https://invoice.example.com${urlPath}`,
    {
      method,
      headers: { Cookie: await cookieFor(userId), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env(),
  );
}

/** 失敗回数の記録は「メール + IP」単位（#120）。この file は1つの IP からの試行として扱う。 */
const LOGIN_IP = '198.51.100.7';

/** ログイン経路のリクエスト。失敗回数の単位を固定するため IP ヘッダを付ける。 */
const LOGIN_HEADERS = { 'Content-Type': 'application/json', 'CF-Connecting-IP': LOGIN_IP };

function failures(email: string): { count: number; expires_at: number } | undefined {
  return db
    .prepare('SELECT count, expires_at FROM login_failures WHERE email = ? AND ip = ?')
    .get(email, LOGIN_IP) as { count: number; expires_at: number } | undefined;
}

describe('ログイン失敗の回数制限（#44）', () => {
  it('並行に10回失敗しても取りこぼさず、上限に達する', async () => {
    await Promise.all(Array.from({ length: 10 }, () => recordFailure(database, 'Attack@Example.com', LOGIN_IP)));

    // 正規化した email で1行に集約され、10回すべてが数えられている。
    expect(failures('attack@example.com')?.count).toBe(10);
    expect(await tooManyAttempts(database, 'attack@example.com', LOGIN_IP)).toBe(true);
    // 大文字・空白違いでも同じ行を見る。
    expect(await tooManyAttempts(database, ' Attack@EXAMPLE.com ', LOGIN_IP)).toBe(true);
  });

  it('8回目の失敗で制限に入る', async () => {
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      await recordFailure(database, 'user@example.com', LOGIN_IP);
      expect(await tooManyAttempts(database, 'user@example.com', LOGIN_IP)).toBe(false);
    }
    await recordFailure(database, 'user@example.com', LOGIN_IP);
    expect(await tooManyAttempts(database, 'user@example.com', LOGIN_IP)).toBe(true);
  });

  it('ログインに成功したら記録を消す', async () => {
    await recordFailure(database, 'user@example.com', LOGIN_IP);
    await recordFailure(database, 'user@example.com', LOGIN_IP);

    await clearFailures(database, 'user@example.com', LOGIN_IP);

    expect(failures('user@example.com')).toBeUndefined();
    expect(await tooManyAttempts(database, 'user@example.com', LOGIN_IP)).toBe(false);
  });

  it('期限切れの記録は数えず、次の失敗で1から数え直す', async () => {
    const expiredAt = Date.now() - 1000;
    db.prepare('INSERT INTO login_failures (email, ip, count, expires_at) VALUES (?, ?, ?, ?)').run(
      'user@example.com',
      LOGIN_IP,
      9,
      expiredAt,
    );

    expect(await tooManyAttempts(database, 'user@example.com', LOGIN_IP)).toBe(false);

    await recordFailure(database, 'user@example.com', LOGIN_IP);
    const row = failures('user@example.com');
    expect(row?.count).toBe(1);
    expect(row?.expires_at).toBeGreaterThan(Date.now());
    expect(await tooManyAttempts(database, 'user@example.com', LOGIN_IP)).toBe(false);
  });

  it('ログイン経由の失敗も D1 に記録され、上限で 429 になる', async () => {
    const login = () =>
      app.request(
        'https://invoice.example.com/api/auth/login',
        { method: 'POST', headers: LOGIN_HEADERS, body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong-password-1' }) },
        env(),
      );

    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect((await login()).status).toBe(401);
    }
    const blocked = await login();
    expect(blocked.status).toBe(429);
    expect(failures('nobody@example.com')?.count).toBe(8);
  });

  it('ログインに成功すると失敗の記録が消える（経路の確認）', async () => {
    const password = 'correct-horse-battery';
    await createUser(database, PASSWORD_PEPPER, 'ok@example.com', password, 'admin', 'active');
    await recordFailure(database, 'ok@example.com', LOGIN_IP);
    expect(failures('ok@example.com')?.count).toBe(1);

    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      { method: 'POST', headers: LOGIN_HEADERS, body: JSON.stringify({ email: 'ok@example.com', password }) },
      env(),
    );

    expect(response.status).toBe(200);
    expect(failures('ok@example.com')).toBeUndefined();
  });
});

describe('明細の行数上限（#46）', () => {
  function line(index: number) {
    return { name: `行${index}`, quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 };
  }

  it('300行を超える PUT は 400 で、DB は変わらない', async () => {
    const owner = addUser('owner@example.com', 'admin');
    const created = (await (await send('POST', '/api/invoices', owner)).json()) as { id: number; number: string };

    const response = await send('PUT', `/api/invoices/${created.id}`, owner, {
      number: created.number,
      issue_date: '2026-12-08',
      customer: { name: '株式会社テスト' },
      lines: Array.from({ length: 301 }, (_, index) => line(index)),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: '明細は300行までです' });
    // 黙って300行に切り捨てて保存していない。
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoice_lines').get()).toEqual({ n: 0 });
    const invoice = db.prepare('SELECT customer_json FROM invoices WHERE id = ?').get(created.id) as {
      customer_json: string;
    };
    expect(JSON.parse(invoice.customer_json)).not.toMatchObject({ name: '株式会社テスト' });
  });

  it('300行ちょうどは保存できる', async () => {
    const owner = addUser('owner@example.com', 'admin');
    const created = (await (await send('POST', '/api/invoices', owner)).json()) as { id: number; number: string };

    const response = await send('PUT', `/api/invoices/${created.id}`, owner, {
      number: created.number,
      issue_date: '2026-12-08',
      customer: { name: '株式会社テスト' },
      lines: Array.from({ length: 300 }, (_, index) => line(index)),
    });

    expect(response.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoice_lines').get()).toEqual({ n: 300 });
  });
});

describe('リクエストサイズの事前制限（#47）', () => {
  it('content-length が上限を超えていたら本文を読まずに 413', async () => {
    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(MAX_BODY_BYTES * 2) },
        body: '{}',
      },
      env(),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'リクエストが大きすぎます' });
  });

  it('content-length が無くても、本文が上限を超えたら 413', async () => {
    // Blob の本文は content-length を伴わない（chunked）ので、ストリーム側の判定を通る。
    const big = new Blob(['a'.repeat(MAX_BODY_BYTES + 1024)], { type: 'application/json' });
    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      { method: 'POST', body: big },
      env(),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'リクエストが大きすぎます' });
  });

  it('通常の JSON はサイズ判定を通って保存できる', async () => {
    const owner = addUser('owner@example.com', 'admin');
    const response = await send('PUT', '/api/settings', owner, { company_name: 'テスト商事' });
    expect(response.status).toBe(200);
  });

  it('通常の urlencoded フォームは従来どおり受け取れる', async () => {
    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': LOGIN_IP },
        body: 'email=nobody%40example.com&password=wrong-password-1',
      },
      env(),
    );
    // フォーム送信の失敗はログイン画面への 303。入力が読めていれば 400 にならない。
    expect(response.status).toBe(303);
    expect(failures('nobody@example.com')?.count).toBe(1);
  });
});

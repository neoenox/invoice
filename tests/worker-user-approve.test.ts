import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createFirstAdmin, createUser, userById } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 承認 API（`POST /api/users/:id/approve`）の権限（issue #121）。
 *
 * `approveUser` が `status = 'pending'` を条件にしていなかったため、
 * 管理者が既存のアクティブな管理者（自分自身を含む）に `{ role: 'user' }` を
 * 送るだけで降格でき、管理者が 0 人になり得た。承認は「承認待ち」だけを対象にし、
 * 承認済みユーザーの role を書き換えられないことを実 DB で確かめる。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const PASSWORD = 'Zx9-torikae-2026';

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
let adminId: number;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-approve-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  adminId = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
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

async function cookieFor(userId: number): Promise<string> {
  const context = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  return (await sessionCookie(context, userId)).split(';')[0] ?? '';
}

async function approve(actorId: number, targetId: number, role?: 'admin' | 'user'): Promise<Response> {
  return app.request(
    `https://invoice.example.com/api/users/${targetId}/approve`,
    {
      method: 'POST',
      headers: { Cookie: await cookieFor(actorId), 'Content-Type': 'application/json' },
      body: JSON.stringify(role ? { role } : {}),
    },
    testEnv(),
  );
}

function auditActions(): string[] {
  return (db.prepare('SELECT action FROM audit_log ORDER BY id').all() as unknown as { action: string }[]).map(
    (row) => row.action,
  );
}

describe('承認 API の権限（#121）', () => {
  it('承認待ちでないユーザーは承認できない（存在しない扱いにしない）', async () => {
    const userId = await createUser(database, PASSWORD_PEPPER, 'user@example.com', PASSWORD, 'user', 'active');

    const response = await approve(adminId, userId, 'admin');

    expect(response.status).toBe(409);
    // 承認していないので監査イベントも残さない。
    expect(auditActions()).not.toContain('approve');
    expect(await userById(database, userId)).toMatchObject({ status: 'active', role: 'user' });
  });

  it('アクティブな管理者を降格できない（自分自身を含む）', async () => {
    const response = await approve(adminId, adminId, 'user');

    expect(response.status).toBe(409);
    // 管理者が 1 人のまま残る。
    expect(await userById(database, adminId)).toMatchObject({ status: 'active', role: 'admin' });
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'").get();
    expect(admins).toEqual({ n: 1 });
  });

  it('他のアクティブ管理者も降格できない', async () => {
    const admin2 = await createUser(database, PASSWORD_PEPPER, 'admin2@example.com', PASSWORD, 'admin', 'active');

    const response = await approve(adminId, admin2, 'user');

    expect(response.status).toBe(409);
    expect(await userById(database, admin2)).toMatchObject({ status: 'active', role: 'admin' });
  });

  it('承認待ちは従来どおり承認でき、指定した role になる', async () => {
    const pending = await createUser(database, PASSWORD_PEPPER, 'new@example.com', PASSWORD, 'user', 'pending');

    const response = await approve(adminId, pending, 'admin');

    expect(response.status).toBe(200);
    expect(await userById(database, pending)).toMatchObject({ status: 'active', role: 'admin' });
    expect(auditActions()).toContain('approve');
  });

  it('二重承認は 409（2回目で role を書き換えない）', async () => {
    const pending = await createUser(database, PASSWORD_PEPPER, 'twice@example.com', PASSWORD, 'user', 'pending');
    expect((await approve(adminId, pending, 'admin')).status).toBe(200);

    const response = await approve(adminId, pending, 'user');

    expect(response.status).toBe(409);
    expect(await userById(database, pending)).toMatchObject({ status: 'active', role: 'admin' });
  });

  it('存在しない ID は 404', async () => {
    const response = await approve(adminId, 9999);

    expect(response.status).toBe(404);
  });
});

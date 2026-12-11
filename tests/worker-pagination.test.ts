import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createFirstAdmin } from '../worker/users';
import { createInvoice } from '../worker/repo';
import { app } from '../worker/worker';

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
        const results = [];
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
let cookie: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-pagination-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  adminId = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const secret = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  cookie = (await sessionCookie(secret, adminId)).split(';')[0] ?? '';

  for (let i = 0; i < 5; i += 1) {
    await createInvoice(database, adminId, undefined, 'admin@example.com');
  }
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('請求書一覧のページ送り', () => {
  it('limit と offset で指定した範囲だけを返す', async () => {
    const response = await app.request('https://invoice.example.com/api/invoices?limit=2&offset=2', {
      method: 'GET',
      headers: { Cookie: cookie },
    }, { DB: database, PASSWORD_PEPPER, SESSION_SECRET } as unknown as Env);
    expect(response.status).toBe(200);
    const rows = (await response.json()) as { id: number }[];
    expect(rows).toHaveLength(2);
    expect(response.headers.get('X-Total-Count')).toBe('5');
  });

  it('limit を付けないと全件を返す', async () => {
    const response = await app.request('https://invoice.example.com/api/invoices', {
      method: 'GET',
      headers: { Cookie: cookie },
    }, { DB: database, PASSWORD_PEPPER, SESSION_SECRET } as unknown as Env);
    expect(response.status).toBe(200);
    const rows = (await response.json()) as { id: number }[];
    expect(rows).toHaveLength(5);
  });
});

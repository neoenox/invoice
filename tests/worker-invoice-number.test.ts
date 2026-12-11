import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { InvoiceNumberConflictError, createInvoice } from '../worker/repo';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 請求書番号の採番（issue #11）。
 *
 * 採番は「既存の最大値 + 1」なので、同時作成では UNIQUE 制約に当たる。
 * 当たった側は読み直して次の番号でやり直し、それでも駄目なら 500 ではなく 409 を返す。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';

type SQLValue = string | number | bigint | null | Uint8Array;

interface BoundStatement {
  sql: string;
  values: SQLValue[];
}

function d1(db: DatabaseSync): D1Database {
  const execute = (sql: string, values: SQLValue[]) => {
    const result = db.prepare(sql).run(...values);
    return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
  };
  const statement = (sql: string, values: SQLValue[]) => ({
    sql,
    values,
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => execute(sql, values),
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    // createInvoice は請求書と監査ログを1つの batch で確定させる（issue #68）。
    // D1 と同じく、途中で失敗したら全部巻き戻す。
    batch: async (statements: BoundStatement[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((entry) => execute(entry.sql, entry.values));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

const UNIQUE = 'D1_ERROR: UNIQUE constraint failed: invoices.owner_id, invoices.number';

/** 最初の `failInserts` 回だけ、請求書の INSERT を含む batch を UNIQUE 違反にする（競合の再現）。 */
function flaky(database: D1Database, failInserts: number): D1Database {
  let remaining = failInserts;
  return {
    prepare: (sql: string) => database.prepare(sql),
    batch: (statements: BoundStatement[]) => {
      if (remaining > 0 && statements.some((entry) => /INSERT INTO invoices/i.test(entry.sql))) {
        remaining -= 1;
        return Promise.reject(new Error(UNIQUE));
      }
      return (database.batch as unknown as (list: BoundStatement[]) => Promise<unknown[]>)(statements);
    },
  } as unknown as D1Database;
}

let dir = '';
let db: DatabaseSync;
let database: D1Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-number-'));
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

function env(overrides: Partial<Env> = {}): Env {
  return {
    DB: database,
    ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
    ...overrides,
  } as unknown as Env;
}

async function cookieFor(userId: number): Promise<string> {
  const dummy = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  return (await sessionCookie(dummy, userId)).split(';')[0] ?? '';
}

describe('請求書番号の採番', () => {
  it('UNIQUE で衝突したら読み直して次の番号で作り直す', async () => {
    await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', 'Zx9-torikae-2026');

    const invoice = await createInvoice(flaky(database, 1), 1, '2026-12-08');

    expect(invoice.number).toBe('202612-001');
    // 実際に保存されたのは1件だけ（衝突した INSERT は入っていない）。
    const count = db.prepare('SELECT COUNT(*) AS count FROM invoices').get() as unknown as { count: number };
    expect(Number(count.count)).toBe(1);
  });

  it('何度やり直しても取れなければ InvoiceNumberConflictError（500 にしない）', async () => {
    await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', 'Zx9-torikae-2026');
    await expect(createInvoice(flaky(database, 5), 1, '2026-12-08')).rejects.toBeInstanceOf(InvoiceNumberConflictError);
  });

  it('POST /api/invoices は採番の競合を 409 で返す', async () => {
    const id = await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', 'Zx9-torikae-2026');
    const response = await app.request(
      'https://invoice.example.com/api/invoices',
      { method: 'POST', headers: { Cookie: await cookieFor(id) } },
      env({ DB: flaky(database, 5) }),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('採番');
  });

  it('初期発行日は日本時間で決める（UTC の前日にならない）', async () => {
    await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', 'Zx9-torikae-2026');
    // 2026-12-10T15:30:00Z は日本時間の 2026-12-11 00:30。
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-10T15:30:00Z'));
      const invoice = await createInvoice(database, 1);
      expect(invoice.issue_date).toBe('2026-12-11');
      expect(invoice.due_date).toBe('2027-01-31');
    } finally {
      vi.useRealTimers();
    }
  });

  it('同時に2件作っても番号が重複しない', async () => {
    await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', 'Zx9-torikae-2026');
    const [a, b] = await Promise.all([
      createInvoice(database, 1, '2026-12-08'),
      createInvoice(database, 1, '2026-12-08'),
    ]);
    expect(new Set([a.number, b.number]).size).toBe(2);
  });
});

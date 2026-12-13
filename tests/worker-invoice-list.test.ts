import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Invoice, InvoicePage } from '../shared/types';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 一覧のページ送り（issue #112）。
 *
 * 以前は全件を返していたため、請求書が増えると一覧の応答と描画が重くなった。
 * `limit` / `offset` で1ページ分だけを返し、絞り込み後の総件数も返す。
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
let cookie = '';

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-list-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  const owner = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const context = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  cookie = (await sessionCookie(context, owner)).split(';')[0] ?? '';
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

function call(method: string, apiPath: string, body?: unknown): Promise<Response> {
  return app.request(
    `https://invoice.example.com${apiPath}`,
    {
      method,
      headers: body === undefined ? { Cookie: cookie } : { Cookie: cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    testEnv(),
  );
}

async function createInvoice(customerName: string, issueDate: string): Promise<Invoice> {
  const created = (await (await call('POST', '/api/invoices')).json()) as Invoice;
  const response = await call('PUT', `/api/invoices/${created.id}`, {
    number: created.number,
    issue_date: issueDate,
    due_date: '2027-01-31',
    status: 'draft',
    customer: { name: customerName, department: '', honorific: '御中', postal_code: '', address: '', email: '' },
    note: '',
    lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 }],
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Invoice;
}

async function list(query = ''): Promise<InvoicePage> {
  const response = await call('GET', `/api/invoices${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as InvoicePage;
}

describe('一覧のページ送り（#112）', () => {
  it('limit と offset で1ページ分だけ返し、総件数も返す', async () => {
    await createInvoice('あ', '2026-12-01');
    await createInvoice('い', '2026-12-02');
    await createInvoice('う', '2026-12-03');

    const first = await list('?limit=2');
    expect(first.total).toBe(3);
    expect(first.limit).toBe(2);
    expect(first.offset).toBe(0);
    // 発行日の新しい順。
    expect(first.rows.map((row) => row.customer_name)).toEqual(['う', 'い']);

    const second = await list('?limit=2&offset=2');
    expect(second.total).toBe(3);
    expect(second.rows.map((row) => row.customer_name)).toEqual(['あ']);

    const empty = await list('?limit=2&offset=4');
    expect(empty.rows).toEqual([]);
    expect(empty.total).toBe(3);
  });

  it('絞り込み後の総件数を返す（検索と併用できる）', async () => {
    await createInvoice('アルファ商事', '2026-12-01');
    await createInvoice('ベータ商事', '2026-12-02');
    await createInvoice('ガンマ商事', '2026-12-03');

    const found = await list('?q=%E3%83%99%E3%83%BC%E3%82%BF');

    expect(found.total).toBe(1);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]!.customer_name).toBe('ベータ商事');
  });

  it('limit は 1〜200 に丸める', async () => {
    await createInvoice('あ', '2026-12-01');

    expect((await list('?limit=0')).limit).toBe(1);
    expect((await list('?limit=9999')).limit).toBe(200);
    expect((await list('?limit=abc')).limit).toBe(50);
    expect((await list('?offset=-5')).offset).toBe(0);
  });

  it('明細の行数ではなく請求書の件数でページを切る', async () => {
    const created = (await (await call('POST', '/api/invoices')).json()) as Invoice;
    await call('PUT', `/api/invoices/${created.id}`, {
      number: created.number,
      issue_date: '2026-12-01',
      due_date: '2027-01-31',
      status: 'draft',
      customer: { name: '複数明細', department: '', honorific: '御中', postal_code: '', address: '', email: '' },
      note: '',
      lines: [
        { item_id: null, name: 'A', quantity_milli: 1000, unit: '式', unit_price: 1000, tax_rate: 10 },
        { item_id: null, name: 'B', quantity_milli: 1000, unit: '式', unit_price: 2000, tax_rate: 10 },
        { item_id: null, name: 'C', quantity_milli: 1000, unit: '式', unit_price: 3000, tax_rate: 10 },
      ],
    });

    const page = await list('?limit=1');

    // 明細3行でも1件として数える（JOIN したまま LIMIT すると行数で切れてしまう）。
    expect(page.total).toBe(1);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]!.total).toBe(6600);
  });
});

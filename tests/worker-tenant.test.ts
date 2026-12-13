import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createInvoice, createCustomer, createItem, saveInvoice } from '../worker/repo';
import { createFirstAdmin, createUser } from '../worker/users';
import { app } from '../worker/worker';

/**
 * テナント分離（issue #17）。Worker を直接叩き、実 DB（node:sqlite + 全マイグレーション）で
 * 「他人のデータは、URL を直接指定しても見えない・変えられない」ことを確かめる。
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
    // repo は明細の入れ替えを batch でまとめる。順に実行し、失敗したら巻き戻す。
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
let alice: number;
let bob: number;
let aliceCookie: string;
let bobCookie: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-tenant-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);

  alice = (await createFirstAdmin(database, PASSWORD_PEPPER, 'alice@example.com', PASSWORD))!;
  bob = await createUser(database, PASSWORD_PEPPER, 'bob@example.com', PASSWORD, 'user', 'active');

  const secret = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  aliceCookie = (await sessionCookie(secret, alice)).split(';')[0] ?? '';
  bobCookie = (await sessionCookie(secret, bob)).split(';')[0] ?? '';
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(): Env {
  return {
    DB: database,
    ASSETS_KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ keys: [], list_complete: true }),
    },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

function request(path: string, cookie: string, init: RequestInit = {}) {
  return app.request(`https://invoice.example.com${path}`, {
    ...init,
    headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  }, env());
}

describe('テナント分離', () => {
  it('他人の請求書は一覧に出ず、id を直接指定しても 404', async () => {
    const invoice = await createInvoice(database, alice, '2026-12-08');
    await saveInvoice(database, alice, invoice.id, {
      ...invoice,
      number: invoice.number,
      customer: { ...invoice.customer, name: 'アリスの顧客' },
      lines: [],
    });

    const list = await request('/api/invoices', bobCookie);
    expect(list.status).toBe(200);
    expect(JSON.stringify(await list.json())).not.toContain(invoice.number);

    expect((await request(`/api/invoices/${invoice.id}`, bobCookie)).status).toBe(404);
    // 本人には見えたまま（他人の 404 と区別が付く）。
    expect((await request(`/api/invoices/${invoice.id}`, aliceCookie)).status).toBe(200);
    expect((await request(`/api/invoices/${invoice.id}`, bobCookie, { method: 'DELETE' })).status).toBe(404);
    expect(
      (await request(`/api/invoices/${invoice.id}`, bobCookie, { method: 'PUT', body: JSON.stringify({ number: '202612-999' }) }))
        .status,
    ).toBe(404);
    expect((await request(`/api/invoices/${invoice.id}/pdf`, bobCookie, { method: 'POST' })).status).toBe(404);
  });

  it('他人の顧客・品目は更新できず 404', async () => {
    const customer = await createCustomer(database, alice, {
      name: 'アリスの顧客',
      department: '',
      honorific: '御中',
      postal_code: '',
      address: '',
      email: '',
    });
    const item = await createItem(database, alice, { name: 'アリスの品目', unit: '式', unit_price: 1000, tax_rate: 10, tax_category: '' });

    expect(
      (await request(`/api/customers/${customer.id}`, bobCookie, { method: 'PUT', body: JSON.stringify({ name: '乗っ取り' }) }))
        .status,
    ).toBe(404);
    expect(
      (await request(`/api/items/${item.id}`, bobCookie, { method: 'PUT', body: JSON.stringify({ name: '乗っ取り' }) }))
        .status,
    ).toBe(404);

    const aliceCustomer = db.prepare('SELECT name FROM customers WHERE id = ?').get(customer.id) as unknown as { name: string };
    expect(aliceCustomer.name).toBe('アリスの顧客');
  });

  it('自分のデータは見える（境界が厳しすぎない）', async () => {
    const invoice = await createInvoice(database, bob, '2026-12-08');
    const response = await request(`/api/invoices/${invoice.id}`, bobCookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: invoice.id, number: invoice.number });
  });

  it('一覧は自分のものだけを返す', async () => {
    await createInvoice(database, alice, '2026-12-08');
    const bobInvoice = await createInvoice(database, bob, '2026-12-08');

    const response = await request('/api/invoices', bobCookie);
    const list = (await response.json()) as { rows: { id: number }[]; total: number };
    expect(list.rows.map((row) => row.id)).toEqual([bobInvoice.id]);
    expect(list.total).toBe(1);
  });
});

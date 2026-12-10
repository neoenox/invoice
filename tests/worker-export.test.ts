import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Invoice, InvoiceInput } from '../shared/types';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 一覧の「Excel出力」（`GET /api/invoices/export.xlsx`）。
 *
 * 応答が本物の `.xlsx`（ZIP）で、シート XML に見出しと明細が入っていることを見る。
 * ZIP は無圧縮（STORE）なので、応答バイト列の中にシート XML がそのまま現れる。
 * 既存の CSV 出力は互換のため残しているので、そちらも壊れていないことを確かめる。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const EMAIL = 'admin@example.com';
const PASSWORD = 'Zx9-torikae-2026';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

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
let cookie = '';

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-export-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  const owner = (await createFirstAdmin(database, PASSWORD_PEPPER, EMAIL, PASSWORD))!;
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

async function call(method: string, apiPath: string, body?: unknown): Promise<Response> {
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

/** 顧客名と明細1行が入った請求書を保存する（出力に載るデータを作る）。 */
async function saveInvoice(customerName: string): Promise<Invoice> {
  const created = (await (await call('POST', '/api/invoices')).json()) as Invoice;
  const input: InvoiceInput = {
    number: created.number,
    issue_date: '2026-12-08',
    due_date: '2027-01-31',
    status: 'draft',
    customer: { name: customerName, department: '', honorific: '御中', postal_code: '', address: '', email: '' },
    note: '',
    lines: [{ item_id: null, name: '作業', quantity_milli: 2500, unit: '式', unit_price: 10000, tax_rate: 10 }],
  };
  const response = await call('PUT', `/api/invoices/${created.id}`, input);
  expect(response.status).toBe(200);
  return (await response.json()) as Invoice;
}

describe('GET /api/invoices/export.xlsx', () => {
  it('ZIP（PK）の .xlsx を返し、シート XML に見出しと顧客名・数値が入る', async () => {
    const invoice = await saveInvoice('株式会社テスト');

    const response = await call('GET', '/api/invoices/export.xlsx');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(XLSX_TYPE);
    expect(response.headers.get('Content-Disposition')).toMatch(
      /^attachment; filename="invoices-\d{8}\.xlsx"; filename\*=UTF-8''/,
    );
    expect(response.headers.get('Cache-Control')).toBe('no-store');

    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);

    // 無圧縮なので、シート XML はそのまま応答に含まれる。
    const sheet = new TextDecoder().decode(bytes);
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t xml:space="preserve">請求書番号</t></is></c>');
    expect(sheet).toContain(
      '<c r="B2" t="inlineStr"><is><t xml:space="preserve">株式会社テスト</t></is></c>',
    );
    expect(sheet).toContain(`<c r="A2" t="inlineStr"><is><t xml:space="preserve">${invoice.number}</t></is></c>`);
    expect(sheet).toContain('<c r="F2" t="inlineStr"><is><t xml:space="preserve">作業</t></is></c>');
    // 数量は milli ではなく実数、単価・金額・税率は数値セル。
    expect(sheet).toContain('<c r="G2"><v>2.5</v></c>');
    expect(sheet).toContain('<c r="I2"><v>10000</v></c>');
    expect(sheet).toContain('<c r="J2"><v>25000</v></c>');
    expect(sheet).toContain('<c r="K2"><v>10</v></c>');
    expect(sheet).toContain('<c r="E2" t="inlineStr"><is><t xml:space="preserve">下書き</t></is></c>');
    expect(sheet).toContain('name="請求書一覧"');
  });

  it('検索語と状態の絞り込みを引き継ぐ', async () => {
    await saveInvoice('株式会社アルファ');
    const beta = await saveInvoice('株式会社ベータ');
    // 発行済みにすると「下書き」の絞り込みから外れる。
    db.prepare("UPDATE invoices SET status = 'issued' WHERE number = ?").run(beta.number);

    const response = await call('GET', '/api/invoices/export.xlsx?status=draft');
    expect(response.status).toBe(200);
    const sheet = new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()));
    expect(sheet).toContain('株式会社アルファ');
    expect(sheet).not.toContain('株式会社ベータ');

    const searched = await call('GET', `/api/invoices/export.xlsx?q=${encodeURIComponent('ベータ')}`);
    const found = new TextDecoder().decode(new Uint8Array(await searched.arrayBuffer()));
    expect(found).toContain('株式会社ベータ');
    expect(found).not.toContain('株式会社アルファ');
  });

  it('未ログインは 401', async () => {
    const response = await app.request('https://invoice.example.com/api/invoices/export.xlsx', {}, testEnv());
    expect(response.status).toBe(401);
  });

  it('既存の CSV 出力はそのまま残る', async () => {
    await saveInvoice('株式会社テスト');

    const response = await call('GET', '/api/invoices/export');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(await response.text()).toContain('株式会社テスト');
  });
});

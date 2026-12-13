import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Invoice } from '../shared/types';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { getInvoice, setInvoiceStatus } from '../worker/repo';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 発行済みの請求書の不変性（issue #6）を実 DB（`node:sqlite`）で確かめる。
 *
 * - 発行済みは内容の変更を 409 で拒否し、同一内容の保存は no-op として通す。
 * - status はクライアントから変更できない（発行は PDF エンドポイントだけ）。
 * - 訂正は複製（下書き）で行う。
 *
 * D1 は本物を使えないので、`prepare` → `bind` → `first`/`all`/`run` と `batch` だけの
 * 最小アダプタを噛ませる（`tests/worker-signup.test.ts` と同じ方式）。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const EMAIL = 'admin@example.com';
const PASSWORD = 'Zx9-torikae-2026';
const LOCKED_MESSAGE = '発行済みの請求書は変更できません。訂正する場合は複製してください。';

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
let owner: number;
let cookie = '';

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-lock-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  owner = (await createFirstAdmin(database, PASSWORD_PEPPER, EMAIL, PASSWORD))!;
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

type InvoiceBody = Pick<Invoice, 'number' | 'issue_date' | 'due_date' | 'status' | 'customer' | 'note' | 'lines'>;

function invoiceBody(invoice: Invoice, overrides: Partial<InvoiceBody> = {}): InvoiceBody {
  return {
    number: invoice.number,
    issue_date: invoice.issue_date,
    due_date: invoice.due_date,
    status: invoice.status,
    customer: invoice.customer,
    note: invoice.note,
    lines: invoice.lines.map((line) => ({
      item_id: line.item_id,
      name: line.name,
      quantity_milli: line.quantity_milli,
      unit: line.unit,
      unit_price: line.unit_price,
      tax_rate: line.tax_rate,
    })),
    ...overrides,
  };
}

async function createDraft(): Promise<Invoice> {
  const response = await call('POST', '/api/invoices');
  expect(response.status).toBe(201);
  return (await response.json()) as Invoice;
}

async function putInvoice(id: number, body: InvoiceBody): Promise<Response> {
  return call('PUT', `/api/invoices/${id}`, body);
}

async function stored(id: number): Promise<Invoice> {
  const invoice = await getInvoice(database, owner, id);
  if (!invoice) throw new Error(`invoice ${id} not found`);
  return invoice;
}

describe('下書きの保存', () => {
  it('内容と status を送っても、status は draft のまま内容だけ保存される', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, {
      number: `${invoice.number}-b`,
      customer: { ...invoice.customer, name: '株式会社テスト' },
      lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
      status: 'issued',
    });

    const response = await putInvoice(invoice.id, body);

    expect(response.status).toBe(200);
    const saved = await stored(invoice.id);
    expect(saved.number).toBe(`${invoice.number}-b`);
    expect(saved.customer.name).toBe('株式会社テスト');
    expect(saved.lines.map((line) => line.name)).toEqual(['作業']);
    // 発行は PDF エンドポイントだけが行う。クライアントの status は無視する。
    expect(saved.status).toBe('draft');
  });
});

describe('発行済みの不変性', () => {
  it('発行済みは内容の変更を 409 で拒否し、DB も変えない', async () => {
    const invoice = await createDraft();
    await setInvoiceStatus(database, owner, invoice.id, 'issued');
    const before = await stored(invoice.id);

    const response = await putInvoice(invoice.id, invoiceBody(before, { number: `${before.number}-x` }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: LOCKED_MESSAGE });
    const after = await stored(invoice.id);
    expect(after.number).toBe(before.number);
    expect(after.issue_date).toBe(before.issue_date);
    expect(after.customer).toEqual(before.customer);
    expect(after.note).toBe(before.note);
    expect(after.lines).toEqual(before.lines);
    expect(after.status).toBe('issued');
  });

  it('発行済みでも内容が同一なら 200（no-op）で status は issued のまま', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, {
      customer: { ...invoice.customer, name: '株式会社テスト' },
      lines: [{ item_id: null, name: '作業', quantity_milli: 1500, unit: '式', unit_price: 8000, tax_rate: 8 }],
    });
    expect((await putInvoice(invoice.id, body)).status).toBe(200);
    await setInvoiceStatus(database, owner, invoice.id, 'issued');
    const before = await stored(invoice.id);

    // 発行が済んだ後も、内容が同じ保存（PDF 出力直後の自動保存）は通す。
    const response = await putInvoice(invoice.id, invoiceBody(before));

    expect(response.status).toBe(200);
    const after = await stored(invoice.id);
    expect(after.status).toBe('issued');
    expect(after.number).toBe(before.number);
    expect(after.lines).toEqual(before.lines);
  });

  it('発行済みは明細の削除も 409 で拒否する', async () => {
    const invoice = await createDraft();
    const withLine = invoiceBody(invoice, {
      customer: { ...invoice.customer, name: '株式会社テスト' },
      lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
    });
    expect((await putInvoice(invoice.id, withLine)).status).toBe(200);
    await setInvoiceStatus(database, owner, invoice.id, 'issued');
    const before = await stored(invoice.id);

    const response = await putInvoice(invoice.id, invoiceBody(before, { lines: [] }));

    expect(response.status).toBe(409);
    expect((await stored(invoice.id)).lines).toHaveLength(1);
  });
});

describe('発行済みの削除（#119）', () => {
  it('発行済みは DELETE を 409 で拒否し、DB から消えない', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, {
      customer: { ...invoice.customer, name: '株式会社テスト' },
      lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
    });
    expect((await putInvoice(invoice.id, body)).status).toBe(200);
    await setInvoiceStatus(database, owner, invoice.id, 'issued');

    const response = await call('DELETE', `/api/invoices/${invoice.id}`);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: LOCKED_MESSAGE });
    // 監査ログの削除イベントも残さない（消していないので）。
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'delete'").get()).toEqual({ n: 0 });
    expect((await stored(invoice.id)).status).toBe('issued');
  });

  it('下書きは従来どおり削除できる', async () => {
    const invoice = await createDraft();

    const response = await call('DELETE', `/api/invoices/${invoice.id}`);

    expect(response.status).toBe(204);
    expect(await getInvoice(database, owner, invoice.id)).toBeNull();
  });
});

describe('訂正は複製で行う', () => {
  it('発行済みを複製すると draft になり、その複製は編集できる', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, {
      customer: { ...invoice.customer, name: '株式会社テスト' },
      note: '毎月の作業',
      lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
    });
    expect((await putInvoice(invoice.id, body)).status).toBe(200);
    await setInvoiceStatus(database, owner, invoice.id, 'issued');

    const response = await call('POST', `/api/invoices/${invoice.id}/duplicate`);

    expect(response.status).toBe(201);
    const copy = (await response.json()) as Invoice;
    expect(copy.id).not.toBe(invoice.id);
    expect(copy.status).toBe('draft');
    expect(copy.number).not.toBe(invoice.number);
    expect(copy.customer.name).toBe('株式会社テスト');
    expect(copy.lines.map((line) => line.name)).toEqual(['作業']);

    const editResponse = await putInvoice(copy.id, invoiceBody(copy, { note: '訂正版', status: 'issued' }));
    expect(editResponse.status).toBe(200);
    const edited = await stored(copy.id);
    expect(edited.note).toBe('訂正版');
    // 複製側も status はサーバーが決める（draft のまま）。
    expect(edited.status).toBe('draft');
    // 元の請求書は発行済みのまま変わらない。
    const original = await stored(invoice.id);
    expect(original.status).toBe('issued');
    expect(original.note).toBe('毎月の作業');
  });
});

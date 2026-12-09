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
 * 楽観ロック（revision, issue #7）を実 DB（`node:sqlite`）で確かめる。
 *
 * - 画面が読んだ revision と一致しなければ 409 で拒否し、DB は変えない。
 * - revision を送らない保存（旧クライアント）は従来どおり通り、revision は増える。
 * - revision の判定は発行済みロックより先（古い画面からの保存は内容が同じでも 409）。
 * - 発行済み + 現在の revision + 同一内容は no-op（revision も変えない）。
 *
 * 方式は `tests/worker-invoice-lock.test.ts` と同じ（D1 は最小アダプタで代用）。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const EMAIL = 'admin@example.com';
const PASSWORD = 'Zx9-torikae-2026';
const CONFLICT_MESSAGE = '他の場所で更新されています。画面を再読み込みしてください。';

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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-revision-'));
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

type InvoiceBody = Pick<Invoice, 'number' | 'issue_date' | 'due_date' | 'status' | 'customer' | 'note' | 'lines'> & {
  revision?: number;
};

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

const WITH_LINE = {
  customer: { name: '株式会社テスト', department: '', honorific: '御中', postal_code: '', address: '', email: '' },
  lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
};

describe('下書きの楽観ロック', () => {
  it('読み込んだ revision で保存すると 200 で revision が1つ増える', async () => {
    const invoice = await createDraft();
    expect(invoice.revision).toBe(1);
    const body = invoiceBody(invoice, WITH_LINE);

    const response = await putInvoice(invoice.id, { ...body, revision: 1 });

    expect(response.status).toBe(200);
    const saved = (await response.json()) as Invoice;
    expect(saved.revision).toBe(2);
    expect(saved.customer.name).toBe('株式会社テスト');
    expect((await stored(invoice.id)).revision).toBe(2);
  });

  it('同じ revision で二度目を送ると 409（競合）になり、内容も revision も変わらない', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, WITH_LINE);
    expect((await putInvoice(invoice.id, { ...body, revision: 1 })).status).toBe(200);

    const stale = invoiceBody(await stored(invoice.id), { number: `${invoice.number}-stale` });
    const response = await putInvoice(invoice.id, { ...stale, revision: 1 });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: CONFLICT_MESSAGE });
    const after = await stored(invoice.id);
    expect(after.revision).toBe(2);
    expect(after.number).toBe(invoice.number);
    expect(after.customer.name).toBe('株式会社テスト');
  });

  it('revision を送らない保存は従来どおり 200（後方互換）で、revision は増える', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, WITH_LINE);

    const response = await putInvoice(invoice.id, body);

    expect(response.status).toBe(200);
    const saved = (await response.json()) as Invoice;
    expect(saved.revision).toBe(2);
    expect((await stored(invoice.id)).revision).toBe(2);
  });
});

describe('発行済みと楽観ロックの組み合わせ', () => {
  it('発行済みに古い revision で同一内容を送ると no-op ではなく 409（競合）になる', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, WITH_LINE);
    expect((await putInvoice(invoice.id, { ...body, revision: 1 })).status).toBe(200);
    await setInvoiceStatus(database, owner, invoice.id, 'issued');
    const before = await stored(invoice.id);
    expect(before.revision).toBe(2);

    // 内容は現在の DB と同じ（＝発行済みロックには触れない）が、revision が1つ古い。
    const response = await putInvoice(invoice.id, { ...invoiceBody(before), revision: 1 });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: CONFLICT_MESSAGE });
    const after = await stored(invoice.id);
    expect(after.revision).toBe(2);
    expect(after.status).toBe('issued');
    expect(after.lines).toEqual(before.lines);
  });

  it('発行済み + 現在の revision + 同一内容は 200（no-op）で revision も変わらない', async () => {
    const invoice = await createDraft();
    const body = invoiceBody(invoice, WITH_LINE);
    expect((await putInvoice(invoice.id, { ...body, revision: 1 })).status).toBe(200);
    await setInvoiceStatus(database, owner, invoice.id, 'issued');
    const before = await stored(invoice.id);

    // PDF 出力直後の自動保存（status だけが issued に変わる）。
    const response = await putInvoice(invoice.id, { ...invoiceBody(before, { status: 'issued' }), revision: 2 });

    expect(response.status).toBe(200);
    const after = await stored(invoice.id);
    expect(after.status).toBe('issued');
    expect(after.revision).toBe(2);
    expect(after.updated_at).toBe(before.updated_at);
    expect(after.lines).toEqual(before.lines);
  });
});

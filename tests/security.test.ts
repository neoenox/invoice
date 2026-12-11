import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';

let server: Server;
let db: DatabaseSync;
let base = '';
let dataDir = '';

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-security-'));
  const context = createApp(dataDir);
  db = context.db;
  server = context.app.listen(0, '127.0.0.1');
  const listening = Promise.withResolvers<void>();
  server.once('listening', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(base + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function createInvoice(): Promise<{ id: number; number: string }> {
  const response = await post('/api/invoices', {});
  expect(response.status).toBe(201);
  return (await response.json()) as { id: number; number: string };
}

function invoiceBody(number: string, overrides: Record<string, unknown> = {}) {
  return {
    number,
    issue_date: '2026-12-08',
    due_date: '2027-01-31',
    status: 'draft',
    customer: { name: '株式会社テスト', honorific: '御中' },
    note: '',
    lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
    ...overrides,
  };
}

describe('境界防御', () => {
  it('127.0.0.1 / localhost 以外の Host を拒否する', async () => {
    // fetch は Host ヘッダを上書きできないため node:http で直接送る。
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: Number(new URL(base).port),
          path: '/api/customers',
          method: 'POST',
          headers: { Host: 'evil.example', 'Content-Type': 'application/json' },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify({ name: 'テスト' }));
    });
    expect(status).toBe(403);
  });

  it('クロスサイト Origin を拒否する', async () => {
    const response = await post('/api/customers', { name: 'テスト' }, { Origin: 'http://evil.example' });
    expect(response.status).toBe(403);
  });

  it('Sec-Fetch-Site: cross-site を拒否する', async () => {
    const response = await post('/api/customers', { name: 'テスト' }, { 'Sec-Fetch-Site': 'cross-site' });
    expect(response.status).toBe(403);
  });

  it('同一オリジンからのリクエストは通す', async () => {
    const response = await post('/api/customers', { name: 'テスト' }, {
      Origin: new URL(base).origin,
      'Sec-Fetch-Site': 'same-origin',
    });
    expect(response.status).toBe(201);
  });
});

describe('入力検証', () => {
  it('存在しない日付を拒否する', async () => {
    const invoice = await createInvoice();
    const response = await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invoiceBody(invoice.number, { issue_date: '2026-02-31' })),
    });
    expect(response.status).toBe(400);
  });

  it('うるう年の 2/29 は通す', async () => {
    const invoice = await createInvoice();
    const response = await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invoiceBody(invoice.number, { issue_date: '2028-02-29', due_date: '2028-03-31' })),
    });
    expect(response.status).toBe(200);
  });

  it('支払期限が発行日より前なら 400', async () => {
    const invoice = await createInvoice();
    const response = await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invoiceBody(invoice.number, { issue_date: '2026-12-10', due_date: '2026-12-01' })),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: '支払期限は発行日以降にしてください' });
  });

  it('支払期限が発行日と同じ日なら通す', async () => {
    const invoice = await createInvoice();
    const response = await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invoiceBody(invoice.number, { issue_date: '2026-12-10', due_date: '2026-12-10' })),
    });
    expect(response.status).toBe(200);
  });

  it('安全整数域を超える明細を拒否する', async () => {
    const invoice = await createInvoice();
    const response = await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        invoiceBody(invoice.number, {
          lines: [{ name: '作業', quantity_milli: 999_999_999_000, unit: '式', unit_price: 999_999_999_999, tax_rate: 10 }],
        }),
      ),
    });
    expect(response.status).toBe(400);
  });
});

describe('一覧検索', () => {
  it('LIKE のワイルドカードを文字として扱う', async () => {
    const invoice = await createInvoice();
    await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        invoiceBody(invoice.number, { customer: { name: '割引50%テスト', honorific: '御中' } }),
      ),
    });

    const search = async (q: string) =>
      (await (await fetch(`${base}/api/invoices?q=${encodeURIComponent(q)}`)).json()) as unknown[];

    // "%" はワイルドカードではなく文字として一致する。
    expect(await search('%')).toHaveLength(1);
    expect(await search('50%')).toHaveLength(1);
    // "_" も 1 文字ワイルドカードではなく文字。"5_" は通常の LIKE なら一致してしまう。
    expect(await search('5_')).toHaveLength(0);
  });
});

describe('Excel出力', () => {
  it('GET /api/invoices/export.xlsx が .xlsx（ZIP）を返す', async () => {
    const invoice = await createInvoice();
    const saved = await fetch(`${base}/api/invoices/${invoice.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invoiceBody(invoice.number, { customer: { name: '株式会社エクセル', honorific: '御中' } })),
    });
    expect(saved.status).toBe(200);

    const response = await fetch(`${base}/api/invoices/export.xlsx`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );

    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    // 無圧縮（STORE）なので、シート XML は応答バイト列にそのまま現れる。
    expect(new TextDecoder().decode(bytes)).toContain('株式会社エクセル');
  });
});

function putInvoice(id: number, body: unknown) {
  return fetch(`${base}/api/invoices/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('発行済みの不変性（ローカル版）', () => {
  it('発行済みは内容の変更を 409 で拒否し、下書きにも戻せない', async () => {
    const invoice = await createInvoice();
    const body = invoiceBody(invoice.number);
    expect((await putInvoice(invoice.id, body)).status).toBe(200);
    db.prepare("UPDATE invoices SET status = 'issued' WHERE id = ?").run(invoice.id);

    const changed = await putInvoice(invoice.id, invoiceBody(invoice.number, { note: 'あとから変更', status: 'draft' }));
    expect(changed.status).toBe(409);
    expect(((await changed.json()) as { error: string }).error).toContain('発行済み');

    const row = db.prepare('SELECT status, note FROM invoices WHERE id = ?').get(invoice.id) as unknown as {
      status: string;
      note: string;
    };
    expect(row.status).toBe('issued');
    expect(row.note).toBe('');

    // 同じ内容の保存は no-op として通す（PDF 出力後の自動保存）。
    expect((await putInvoice(invoice.id, body)).status).toBe(200);
  });

  it('発行元の会社名が空なら PDF を作らない', async () => {
    db.prepare("UPDATE settings SET company_name = '' WHERE id = 1").run();
    const invoice = await createInvoice();
    expect((await putInvoice(invoice.id, invoiceBody(invoice.number))).status).toBe(200);

    const response = await fetch(`${base}/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('会社名');
  });
});

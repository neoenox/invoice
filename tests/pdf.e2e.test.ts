import fs from 'node:fs';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { closeBrowser } from '../server/pdf';

let server: Server;
let db: DatabaseSync;
let base = '';
let dataDir = '';

async function jsonRequest<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(base + url, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

async function createTestInvoice(lines: { name: string; quantity_milli: number; unit_price: number; tax_rate: number }[]) {
  const created = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
  await jsonRequest(`/api/invoices/${created.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      number: created.number,
      issue_date: '2026-12-08',
      due_date: '2027-01-31',
      status: 'draft',
      customer: {
        name: '株式会社テスト',
        department: '経理部 山田',
        honorific: '御中',
        postal_code: '100-0001',
        address: '東京都千代田区千代田1-1',
        email: 'test@example.com',
      },
      note: 'テスト備考',
      lines: lines.map((line) => ({ ...line, item_id: null, unit: '式' })),
    }),
  });
  return created;
}

async function fetchPdfText(id: number) {
  const response = await fetch(`${base}/api/invoices/${id}/pdf`, { method: 'POST' });
  expect(response.status).toBe(200);
  const buffer = new Uint8Array(await response.arrayBuffer());
  expect(new TextDecoder().decode(buffer.slice(0, 5))).toBe('%PDF-');

  const doc = await pdfjs.getDocument({ data: buffer, useSystemFonts: true }).promise;
  let text = '';
  for (let index = 1; index <= doc.numPages; index += 1) {
    const page = await doc.getPage(index);
    const content = await page.getTextContent();
    text += content.items.map((item) => ('str' in item ? item.str : '')).join('');
  }
  // フォントによっては ToUnicode が康熙部首（U+2F00 帯）を返す（例: 月 → ⽉）ので、
  // 抽出テキストは NFKC で揃えてから比較する。
  return { text: text.normalize('NFKC').replace(/\s+/g, ''), pages: doc.numPages };
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-e2e-'));
  const context = createApp(dataDir);
  db = context.db;
  server = context.app.listen(0, '127.0.0.1');
  const listening = Promise.withResolvers<void>();
  server.once('listening', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;

  await jsonRequest('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({
      company_name: 'テスト事務所',
      address: '東京都新宿区1-2-3',
      tel: '03-0000-0000',
      email: 'billing@example.com',
      registration_no: 'T1234567890123',
      bank_info: 'テスト銀行 本店 普通 1234567 テストジムショ',
      default_note: '',
    }),
  });
});

afterAll(async () => {
  await closeBrowser();
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('請求書PDF', () => {
  it('税率ごとの税額と合計をPDFに出力し、発行済みにする', async () => {
    const invoice = await createTestInvoice([
      { name: 'Webサイト制作', quantity_milli: 2000, unit_price: 100000, tax_rate: 10 },
      { name: '保守費', quantity_milli: 1000, unit_price: 108000, tax_rate: 8 },
    ]);

    const { text, pages } = await fetchPdfText(invoice.id);
    expect(pages).toBe(1);

    expect(text).toContain('株式会社テスト');
    expect(text).toContain('2026年12月8日');
    expect(text).toContain(invoice.number);
    expect(text).toContain('200,000');
    expect(text).toContain('108,000');
    expect(text).toContain('20,000');
    expect(text).toContain('8,640');
    expect(text).toContain('336,640');
    expect(text).toContain('T1234567890123');

    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('about:blank');

    const stored = await jsonRequest<{ status: string }>(`/api/invoices/${invoice.id}`, { method: 'GET' });
    expect(stored.status).toBe('issued');
  }, 60_000);

  it('明細が長い場合は複数ページに分割され、合計は最終ページに載る', async () => {
    const lines = Array.from({ length: 60 }, (_, index) => ({
      name: `作業項目 ${index + 1}`,
      quantity_milli: 1000,
      unit_price: 10000,
      tax_rate: 10,
    }));
    const invoice = await createTestInvoice(lines);

    const { text, pages } = await fetchPdfText(invoice.id);
    expect(pages).toBeGreaterThan(1);
    expect(text).toContain('600,000');
    expect(text).toContain('660,000');
    expect(text).toContain('作業項目60');
    expect(text).toContain(`${pages}/${pages}`);
  }, 60_000);

  it('宛名や明細が空ならPDFを作らない', async () => {
    const created = await jsonRequest<{ id: number }>('/api/invoices', { method: 'POST' });
    const response = await fetch(`${base}/api/invoices/${created.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(400);
  });

  it('発行後に設定を変えても、再出力は発行時 PDF と一致する（issue #95）', async () => {
    const invoice = await createTestInvoice([
      { name: '作業', quantity_milli: 1000, unit_price: 10000, tax_rate: 10 },
    ]);
    const first = await fetch(`${base}/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(first.status).toBe(200);
    const firstBytes = Buffer.from(await first.arrayBuffer());

    // 発行後に発行元を変えても、保存済み PDF が返る。
    await jsonRequest('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ company_name: '変更後の事務所', address: '東京都港区9-9-9' }),
    });

    const second = await fetch(`${base}/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(second.status).toBe(200);
    const secondBytes = Buffer.from(await second.arrayBuffer());
    expect(secondBytes.equals(firstBytes)).toBe(true);

    const stored = await jsonRequest<{ status: string; issued_hash: string }>(`/api/invoices/${invoice.id}`, {
      method: 'GET',
    });
    expect(stored.status).toBe('issued');
    expect(stored.issued_hash).toBe(crypto.createHash('sha256').update(firstBytes).digest('hex'));
  }, 60_000);
});

import fs from 'node:fs';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { findChrome } from '../server/pdf';

/**
 * 画面を実ブラウザで確認する E2E（issue の振り返りで見つかった穴）。
 *
 * typecheck や build では、disabled の効き方・エラー表示・sandbox 属性は保証できない。
 * `npm run test:ui` は先に `npm run build` してからこのテストを実行する。
 */

let server: Server;
let db: DatabaseSync;
let browser: Browser;
let base = '';
let dataDir = '';
let issuedId = 0;
let draftId = 0;

async function jsonRequest<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(base + url, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!response.ok) {
    throw new Error(`${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

async function createInvoice(name: string): Promise<number> {
  const created = await jsonRequest<{ id: number; number: string }>('/api/invoices', { method: 'POST' });
  await jsonRequest(`/api/invoices/${created.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      number: created.number,
      issue_date: '2026-12-08',
      due_date: '2027-01-31',
      status: 'draft',
      customer: {
        name,
        department: '',
        honorific: '御中',
        postal_code: '',
        address: '',
        email: '',
      },
      note: '',
      lines: [{ item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
    }),
  });
  return created.id;
}

async function open(hash: string): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded' });
  return page;
}

beforeAll(async () => {
  if (!fs.existsSync(path.resolve('dist/index.html'))) {
    throw new Error('dist がありません。先に `npm run build` を実行してください（`npm run test:ui` なら自動で走ります）。');
  }

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-ui-'));
  const context = createApp(dataDir);
  db = context.db;
  server = context.app.listen(0, '127.0.0.1');
  const listening = Promise.withResolvers<void>();
  server.once('listening', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('no port');
  }
  base = `http://127.0.0.1:${address.port}`;

  issuedId = await createInvoice('発行済み商事');
  db.prepare("UPDATE invoices SET status = 'issued' WHERE id = ?").run(issuedId);
  draftId = await createInvoice('下書き商事');

  browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}, 60_000);

afterAll(async () => {
  await browser?.close().catch(() => undefined);
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('請求書エディタ（実ブラウザ）', () => {
  it('発行済みは読み取り専用で、PDF の再出力は押せる', async () => {
    const page = await open(`#/invoices/${issuedId}`);
    await page.waitForSelector('.lock-banner', { timeout: 15_000 });

    expect(await page.$eval('fieldset.editor-form', (element) => (element as HTMLFieldSetElement).disabled)).toBe(true);
    expect(await page.$eval('button.btn.btn-primary', (element) => (element as HTMLButtonElement).disabled)).toBe(false);

    await page.close();
  }, 60_000);

  it('数量が不正ならエラーを出して保存せず、PDF を押せなくする', async () => {
    const page = await open(`#/invoices/${draftId}`);
    const input = await page.waitForSelector('table.lines-input tbody tr:first-child td.c-qty input', { timeout: 15_000 });
    if (!input) {
      throw new Error('数量の入力欄が見つかりません');
    }

    await input.click({ count: 3 });
    await input.type('1,000');

    await page.waitForSelector('.error-banner', { timeout: 10_000 });
    expect(await page.$eval('.error-banner', (element) => element.textContent ?? '')).toContain('数量は数字');
    expect(await page.$eval('button.btn.btn-primary', (element) => (element as HTMLButtonElement).disabled)).toBe(true);

    await page.close();
  }, 60_000);

  it('プレビューの iframe は sandbox 付きで描画される', async () => {
    const page = await open(`#/invoices/${draftId}`);
    await page.waitForSelector('.preview-pane iframe', { timeout: 15_000 });
    expect(await page.$eval('.preview-pane iframe', (element) => element.getAttribute('sandbox'))).toBe(
      'allow-same-origin',
    );
    await page.close();
  }, 60_000);
});

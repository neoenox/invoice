import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * ローカル版の発行時 PDF 保存（P1）。
 * 発行済みの再出力は、発行時に保存したバイト列をそのまま返す。
 * ブラウザはテストで使えないので、`renderPdf` だけ差し替える。
 */

const renderState = vi.hoisted(() => ({ count: 0 }));

vi.mock('../server/pdf', () => ({
  renderPdf: async () => {
    renderState.count += 1;
    return new TextEncoder().encode(`%PDF-fake-${renderState.count}`);
  },
  closeBrowser: async () => undefined,
}));

import { createApp } from '../server/app';

let server: Server;
let base = '';
let dataDir = '';

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-issued-local-'));
  const context = createApp(dataDir);
  server = context.app.listen(0, '127.0.0.1');
  const listening = Promise.withResolvers<void>();
  server.once('listening', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;

  await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ company_name: 'テスト事務所' }),
  });
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function readyInvoice(): Promise<{ id: number; number: string }> {
  const created = (await (await fetch(`${base}/api/invoices`, { method: 'POST' })).json()) as {
    id: number;
    number: string;
  };
  const saved = await fetch(`${base}/api/invoices/${created.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      number: created.number,
      issue_date: '2026-12-08',
      customer: { name: '株式会社テスト', honorific: '御中' },
      lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10_000, tax_rate: 10 }],
    }),
  });
  expect(saved.status).toBe(200);
  return created;
}

describe('ローカル版の発行済み PDF', () => {
  it('発行すると PDF を保存し、再出力は同じバイト列を返す', async () => {
    renderState.count = 0;
    const invoice = await readyInvoice();

    const first = new Uint8Array(
      await (await fetch(`${base}/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).arrayBuffer(),
    );
    expect(new TextDecoder().decode(first)).toBe('%PDF-fake-1');
    expect(renderState.count).toBe(1);

    const second = new Uint8Array(
      await (await fetch(`${base}/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).arrayBuffer(),
    );
    expect(renderState.count).toBe(1);
    expect(second).toEqual(first);
  });
});

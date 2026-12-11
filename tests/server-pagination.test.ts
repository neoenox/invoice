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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-server-pagination-'));
  const context = createApp(dataDir);
  db = context.db;
  server = context.app.listen(0, '127.0.0.1');
  const listening = Promise.withResolvers<void>();
  server.once('listening', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;

  for (let i = 0; i < 5; i += 1) {
    const response = await fetch(base + '/api/invoices', { method: 'POST' });
    const created = (await response.json()) as { id: number; number: string };
    await fetch(base + `/api/invoices/${created.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        number: created.number,
        issue_date: '2026-12-08',
        due_date: '2027-01-31',
        status: 'draft',
        customer: { name: '株式会社テスト', honorific: '御中' },
        note: '',
        lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
      }),
    });
  }
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('請求書一覧のページ送り（ローカル）', () => {
  it('limit と offset で指定した範囲だけを返す', async () => {
    const response = await fetch(base + '/api/invoices?limit=2&offset=2');
    expect(response.status).toBe(200);
    const rows = (await response.json()) as { id: number }[];
    expect(rows).toHaveLength(2);
    expect(response.headers.get('X-Total-Count')).toBe('5');
  });

  it('limit を付けないと全件を返す', async () => {
    const response = await fetch(base + '/api/invoices');
    const rows = (await response.json()) as { id: number }[];
    expect(rows).toHaveLength(5);
  });
});

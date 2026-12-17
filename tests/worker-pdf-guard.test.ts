import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import {
  PDF_LEASE_MS,
  PDF_MAX_CONCURRENCY,
  PDF_RATE_LIMIT,
  PDF_RATE_WINDOW_MS,
  acquirePdfSlot,
  recordPdfRender,
} from '../worker/pdf-guard';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * PDF 生成のレート制限・同時実行制御（issue #15）。
 * 描画そのものはテストできないので `renderPdf` を差し替え、枠の取り合いだけを検証する。
 */

const renderState = vi.hoisted(() => ({ count: 0, fail: false }));

vi.mock('../worker/pdf', () => {
  class PdfUnavailableError extends Error {}
  return {
    PdfUnavailableError,
    renderPdf: async () => {
      if (renderState.fail) throw new PdfUnavailableError('描画できませんでした');
      renderState.count += 1;
      return new TextEncoder().encode(`%PDF-fake-${renderState.count}`);
    },
  };
});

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
let store: Map<string, Uint8Array>;

beforeEach(async () => {
  renderState.count = 0;
  renderState.fail = false;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-pdf-guard-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  store = new Map();

  const owner = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const context = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  cookie = (await sessionCookie(context, owner)).split(';')[0] ?? '';
  // 発行元の会社名が空だと発行できない（issue #109）。
  await request('/api/settings', { method: 'PUT', body: JSON.stringify({ company_name: 'テスト事務所' }) });
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(): Env {
  return {
    DB: database,
    ASSETS_KV: {
      get: async (key: string) => store.get(key)?.slice() ?? null,
      put: async (key: string, value: Uint8Array) => {
        store.set(key, new Uint8Array(value));
      },
      delete: async (key: string) => {
        store.delete(key);
      },
      list: async () => ({ keys: [], list_complete: true }),
    },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

function request(pathname: string, init: RequestInit = {}) {
  return app.request(
    `https://invoice.example.com${pathname}`,
    { ...init, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) } },
    env(),
  );
}

async function readyInvoice(): Promise<{ id: number; number: string }> {
  const created = (await (await request('/api/invoices', { method: 'POST' })).json()) as {
    id: number;
    number: string;
  };
  await request(`/api/invoices/${created.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      number: created.number,
      issue_date: '2026-12-08',
      customer: { name: '株式会社テスト', honorific: '御中' },
      lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10_000, tax_rate: 10 }],
    }),
  });
  return created;
}

function logRender(ownerId: number, at: number): void {
  db.prepare('INSERT INTO pdf_render_log (owner_id, at) VALUES (?, ?)').run(ownerId, at);
}

function lease(ownerId: number, expiresAt: number): void {
  db.prepare('INSERT INTO pdf_leases (owner_id, expires_at) VALUES (?, ?)').run(ownerId, expiresAt);
}

function leaseCount(ownerId: number): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM pdf_leases WHERE owner_id = ?').get(ownerId) as { n: number }).n;
}

describe('acquirePdfSlot', () => {
  it('枠を取り、release で返す', async () => {
    const slot = await acquirePdfSlot(database, 1, 1_000_000);
    expect(slot.ok).toBe(true);
    if (!slot.ok) return;
    expect(slot.remaining).toBe(PDF_RATE_LIMIT - 1);
    expect(leaseCount(1)).toBe(1);
    // 枠を取っただけでは回数を消費しない（描画の成功後に記録する。issue #123）。
    expect(db.prepare('SELECT COUNT(*) AS n FROM pdf_render_log WHERE owner_id = 1').get()).toEqual({ n: 0 });

    await recordPdfRender(database, 1, 1_000_000);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pdf_render_log WHERE owner_id = 1').get()).toEqual({ n: 1 });

    await slot.release();
    expect(leaseCount(1)).toBe(0);
    // 二重 release でも壊れない。
    await slot.release();
    expect(leaseCount(1)).toBe(0);
  });

  it('1時間の上限を超えたら rate-limit を返す', async () => {
    const now = 10_000_000;
    for (let index = 0; index < PDF_RATE_LIMIT; index += 1) logRender(1, now - index * 1000);

    const slot = await acquirePdfSlot(database, 1, now);
    expect(slot.ok).toBe(false);
    if (slot.ok) return;
    expect(slot.reason).toBe('rate-limit');
    // 最も古い試行が窓から外れる時刻を返す。
    expect(slot.retryAt).toBe(now - (PDF_RATE_LIMIT - 1) * 1000 + PDF_RATE_WINDOW_MS);
  });

  it('窓の外の記録は acquire のときに掃除する（行が増え続けない）', async () => {
    const now = 10_000_000;
    logRender(1, now - PDF_RATE_WINDOW_MS - 1000);
    logRender(1, now - 1000);

    const slot = await acquirePdfSlot(database, 1, now);
    expect(slot.ok).toBe(true);
    // 窓の外の1行だけが消え、窓内の1行は残る。
    expect(db.prepare('SELECT COUNT(*) AS n FROM pdf_render_log').get()).toEqual({ n: 1 });
    if (slot.ok) await slot.release();
  });

  it('1時間より古い試行は数えない', async () => {
    const now = 10_000_000;
    for (let index = 0; index < PDF_RATE_LIMIT; index += 1) logRender(1, now - PDF_RATE_WINDOW_MS - 1000 - index);
    const slot = await acquirePdfSlot(database, 1, now);
    expect(slot.ok).toBe(true);
  });

  it('同じ人が同時に2本は走らせない', async () => {
    const first = await acquirePdfSlot(database, 1, 1_000_000);
    expect(first.ok).toBe(true);
    const second = await acquirePdfSlot(database, 1, 1_000_000);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('busy');
  });

  it('全体の枠が埋まったら busy（他の人の生成を潰さない）', async () => {
    const now = 1_000_000;
    lease(2, now + PDF_LEASE_MS);
    lease(3, now + PDF_LEASE_MS);

    const slot = await acquirePdfSlot(database, 1, now);
    expect(slot.ok).toBe(false);
    if (slot.ok) return;
    expect(slot.reason).toBe('busy');
    expect(slot.retryAt).toBe(now + PDF_LEASE_MS);
  });

  it('期限切れのリースは回収してから枠を取る', async () => {
    const now = 1_000_000;
    lease(2, now - 1);
    lease(3, now - 1);
    const slot = await acquirePdfSlot(database, 1, now);
    expect(slot.ok).toBe(true);
    if (!slot.ok) return;
    // 他の人の期限切れリースは消えている。
    expect(db.prepare('SELECT COUNT(*) AS n FROM pdf_leases').get()).toEqual({ n: 1 });
    await slot.release();
  });

  it(`同時実行の枠は ${PDF_MAX_CONCURRENCY} 本`, async () => {
    expect(PDF_MAX_CONCURRENCY).toBeGreaterThan(0);
    const first = await acquirePdfSlot(database, 1, 1_000_000);
    const second = await acquirePdfSlot(database, 2, 1_000_000);
    const third = await acquirePdfSlot(database, 3, 1_000_000);
    expect([first.ok, second.ok, third.ok]).toEqual([true, true, false]);
  });

  it('同一 owner で同時実行すると成功は1件だけ', async () => {
    const results = await Promise.all([
      acquirePdfSlot(database, 1, 1_000_000),
      acquirePdfSlot(database, 1, 1_000_000),
    ]);
    let okCount = 0;
    for (const slot of results) if (slot.ok) okCount += 1;
    expect(okCount).toBe(1);
  });

  it('異なる owner なら同時実行で最大2件まで成功する', async () => {
    const results = await Promise.all([
      acquirePdfSlot(database, 1, 1_000_000),
      acquirePdfSlot(database, 2, 1_000_000),
      acquirePdfSlot(database, 3, 1_000_000),
    ]);
    let okCount = 0;
    for (const slot of results) if (slot.ok) okCount += 1;
    expect(okCount).toBe(PDF_MAX_CONCURRENCY);
  });

  it('残り9回の状態から同時に2本走っても合計10回を超えない', async () => {
    const now = 10_000_000;
    for (let index = 0; index < PDF_RATE_LIMIT - 1; index += 1) {
      logRender(1, now - (PDF_RATE_LIMIT - index) * 1000);
    }
    const results = await Promise.all([
      acquirePdfSlot(database, 1, now),
      acquirePdfSlot(database, 1, now),
    ]);
    let okCount = 0;
    for (const slot of results) if (slot.ok) okCount += 1;
    expect(okCount).toBe(1);
    // 成功した分を描画成功として記録しても合計は PDF_RATE_LIMIT を超えない。
    for (const slot of results) {
      if (slot.ok) {
        await slot.release();
        await recordPdfRender(database, 1, now);
      }
    }
    const total = db.prepare('SELECT COUNT(*) AS n FROM pdf_render_log WHERE owner_id = 1').get() as { n: number };
    expect(total.n).toBeLessThanOrEqual(PDF_RATE_LIMIT);
  });
});

describe('POST /api/invoices/:id/pdf の制限', () => {
  it('成功すると残量ヘッダを返し、試行を記録する', async () => {
    const invoice = await readyInvoice();
    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-pdf-quota-remaining')).toBe(String(PDF_RATE_LIMIT - 1));
    expect(db.prepare('SELECT COUNT(*) AS n FROM pdf_render_log WHERE owner_id = 1').get()).toEqual({ n: 1 });
    // リースは解放されている。
    expect(leaseCount(1)).toBe(0);
  });

  it('描画に失敗したら回数を消費しない（issue #123）', async () => {
    const invoice = await readyInvoice();
    renderState.fail = true;

    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });

    expect(response.status).toBe(503);
    expect(renderState.count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pdf_render_log WHERE owner_id = 1').get()).toEqual({ n: 0 });
    // 失敗してもリースは解放する（次の出力が詰まらない）。
    expect(leaseCount(1)).toBe(0);
  });

  it('保存済み PDF の再出力は回数を消費しない', async () => {
    const invoice = await readyInvoice();
    expect((await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' })).status).toBe(200);
    expect(renderState.count).toBe(1);

    const again = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(again.status).toBe(200);
    expect(renderState.count).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pdf_render_log WHERE owner_id = 1').get()).toEqual({ n: 1 });
  });

  it('上限超過は 503 ではなく 429 で、再試行時刻を返す', async () => {
    const invoice = await readyInvoice();
    const now = Date.now();
    for (let index = 0; index < PDF_RATE_LIMIT; index += 1) logRender(1, now - index * 1000);

    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(429);
    const body = (await response.json()) as { error: string; retryAt: string; retry_after_seconds: number };
    expect(body.error).toContain('1時間');
    expect(body.retry_after_seconds).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(body.retryAt))).toBe(false);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    // 描画まで進んでいないので、無料枠を消費していない。
    expect(renderState.count).toBe(0);
  });

  it('全体が混み合っていれば 503（自分のせいではないので 429 にしない）', async () => {
    const invoice = await readyInvoice();
    const now = Date.now();
    lease(2, now + PDF_LEASE_MS);
    lease(3, now + PDF_LEASE_MS);

    const response = await request(`/api/invoices/${invoice.id}/pdf`, { method: 'POST' });
    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(renderState.count).toBe(0);
  });
});

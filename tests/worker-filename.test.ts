import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { str } from '../shared/validate';
import type { Invoice } from '../shared/types';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { createFirstAdmin } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 出力ファイル名と文字列の切り詰め（サロゲートペア）。
 *
 * 絵文字などのサロゲートペアの途中で切ると、ヘッダの encodeURIComponent が
 * URIError を投げて PDF/Excel のダウンロードが 500 になる。文字列の上限でも
 * 途中で切らず、壊れた文字（U+FFFD）を保存しない。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';
const PASSWORD = 'Zx9-torikae-2026';
type SQLValue = string | number | bigint | null | Uint8Array;

function d1(db: DatabaseSync, onLease?: () => Promise<void>): D1Database {
  let armed = onLease !== undefined;
  const execute = (sql: string, values: SQLValue[]) => {
    const result = db.prepare(sql).run(...values);
    return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
  };
  const statement = (sql: string, values: SQLValue[]) => ({
    sql,
    values,
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => {
      if (armed && sql.includes('INSERT OR IGNORE INTO audit_lease')) {
        armed = false;
        await onLease!();
      }
      return execute(sql, values);
    },
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    batch: async (statements: { sql: string; values: SQLValue[] }[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((entry) => execute(entry.sql, entry.values));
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-filename-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
  owner = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const context = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  cookie = (await sessionCookie(context, owner)).split(';')[0] ?? '';
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(): Env {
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
    env(),
  );
}

describe('出力ファイル名のサロゲートペア', () => {
  it('宛名の絵文字が80文字の境目でも Excel が 500 にならずダウンロードできる', async () => {
    // ファイル名は「請求書_202612-001_」の15文字の後に宛名が続く。
    // 宛名の 65 文字目（1始まり）が絵文字の上位サロゲートになる位置。
    const customerName = `${'a'.repeat(64)}😀`;
    const created = (await (await call('POST', '/api/invoices')).json()) as Invoice;
    const saved = await call('PUT', `/api/invoices/${created.id}`, {
      number: '202612-001',
      issue_date: '2026-12-08',
      due_date: '2027-01-31',
      status: 'draft',
      customer: { name: customerName, honorific: '御中' },
      note: '',
      lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
      revision: created.revision ?? 1,
    });
    expect(saved.status).toBe(200);

    const response = await call('GET', `/api/invoices/${created.id}/xlsx`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('spreadsheetml');
    expect(response.headers.get('content-disposition')).toContain('filename');
  });

  it('日本語の請求書番号でも Excel が 500 にならず、filename= は ASCII になる', async () => {
    const created = (await (await call('POST', '/api/invoices')).json()) as Invoice;
    const saved = await call('PUT', `/api/invoices/${created.id}`, {
      number: '第1号',
      issue_date: '2026-12-08',
      customer: { name: '株式会社テスト', honorific: '御中' },
      lines: [{ name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 }],
    });
    expect(saved.status).toBe(200);

    const response = await call('GET', `/api/invoices/${created.id}/xlsx`);
    expect(response.status).toBe(200);
    const disposition = response.headers.get('content-disposition') ?? '';
    const fallback = /filename="([^"]*)"/.exec(disposition)?.[1] ?? '';
    expect(fallback).toMatch(/^[\x20-\x7e]+$/);
    expect(disposition).toContain(encodeURIComponent('請求書_第1号_株式会社テスト.xlsx'));
  });

  it('上限で切るときにサロゲートペアを分断せず、孤立サロゲートも残さない', () => {
    expect(str(`${'あ'.repeat(199)}😀`, 200)).toBe('あ'.repeat(199));
    expect(str('\ud83d', 200)).toBe('\uFFFD');
    expect(str(`a${'😀'.repeat(5)}`, 5)).toBe('a😀😀');
  });
});

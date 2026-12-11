import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { verifyAuditChain } from '../worker/repo';
import { createFirstAdmin, createUser } from '../worker/users';
import { app } from '../worker/worker';

/**
 * 監査ログ（issue #21）。
 *
 * - 設定・顧客・品目・ユーザーの管理操作も記録する
 * - 請求書を削除しても履歴は残る
 * - ハッシュ鎖で改ざんを検出できる
 * - 管理者だけが一覧・検索・CSV 出力できる
 */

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
let adminId: number;
let adminCookie: string;
let memberCookie: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-audit-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);

  adminId = (await createFirstAdmin(database, PASSWORD_PEPPER, 'admin@example.com', PASSWORD))!;
  const memberId = await createUser(database, PASSWORD_PEPPER, 'member@example.com', PASSWORD, 'user', 'active');

  const secret = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  adminCookie = (await sessionCookie(secret, adminId)).split(';')[0] ?? '';
  memberCookie = (await sessionCookie(secret, memberId)).split(';')[0] ?? '';
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(): Env {
  return {
    DB: database,
    ASSETS_KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ keys: [], list_complete: true }),
    },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

function request(path: string, cookie: string, init: RequestInit = {}) {
  return app.request(
    `https://invoice.example.com${path}`,
    { ...init, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) } },
    env(),
  );
}

function auditRows(): { entity: string; entity_id: number | null; action: string; actor: string | null; hash: string }[] {
  return db
    .prepare('SELECT entity, entity_id, action, actor, hash FROM audit_log ORDER BY id')
    .all() as unknown as { entity: string; entity_id: number | null; action: string; actor: string | null; hash: string }[];
}

describe('監査ログの記録範囲', () => {
  it('設定・顧客・品目の変更を操作者つきで記録する', async () => {
    expect((await request('/api/settings', adminCookie, { method: 'PUT', body: JSON.stringify({ company_name: '事務所' }) })).status).toBe(200);

    const customer = (await (
      await request('/api/customers', adminCookie, { method: 'POST', body: JSON.stringify({ name: '顧客A' }) })
    ).json()) as { id: number };
    await request(`/api/customers/${customer.id}`, adminCookie, {
      method: 'PUT',
      body: JSON.stringify({ name: '顧客B' }),
    });

    const item = (await (
      await request('/api/items', adminCookie, { method: 'POST', body: JSON.stringify({ name: '品目A', unit_price: 100 }) })
    ).json()) as { id: number };
    await request(`/api/items/${item.id}`, adminCookie, { method: 'PUT', body: JSON.stringify({ unit_price: 200 }) });

    const rows = auditRows();
    expect(rows.map((row) => `${row.entity}:${row.action}`)).toEqual([
      'settings:update',
      'customer:create',
      'customer:update',
      'item:create',
      'item:update',
    ]);
    expect(rows.every((row) => row.actor === 'admin@example.com')).toBe(true);
  });

  it('請求書を削除しても削除の履歴は残る', async () => {
    const invoice = (await (await request('/api/invoices', adminCookie, { method: 'POST' })).json()) as { id: number };
    expect((await request(`/api/invoices/${invoice.id}`, adminCookie, { method: 'DELETE' })).status).toBe(204);

    const rows = auditRows().filter((row) => row.entity === 'invoice');
    expect(rows.map((row) => row.action)).toEqual(['create', 'delete']);
  });

  it('ユーザーの承認・削除を管理者の操作として記録する', async () => {
    const pendingId = await createUser(database, PASSWORD_PEPPER, 'pending@example.com', PASSWORD, 'user', 'pending');
    await request(`/api/users/${pendingId}/approve`, adminCookie, { method: 'POST', body: JSON.stringify({ role: 'user' }) });
    await request(`/api/users/${pendingId}`, adminCookie, { method: 'DELETE' });

    const rows = auditRows().filter((row) => row.entity === 'user');
    expect(rows.map((row) => row.action)).toEqual(['approve', 'delete']);
    expect(rows.every((row) => row.actor === 'admin@example.com')).toBe(true);
  });
});

describe('ハッシュ鎖', () => {
  it('記録した鎖は検算できる', async () => {
    await request('/api/settings', adminCookie, { method: 'PUT', body: JSON.stringify({ company_name: '事務所' }) });
    await request('/api/customers', adminCookie, { method: 'POST', body: JSON.stringify({ name: '顧客A' }) });
    expect(await verifyAuditChain(database, adminId)).toBeNull();
  });

  it('途中の行を書き換えると検出する', async () => {
    await request('/api/settings', adminCookie, { method: 'PUT', body: JSON.stringify({ company_name: '事務所' }) });
    await request('/api/customers', adminCookie, { method: 'POST', body: JSON.stringify({ name: '顧客A' }) });

    const first = db.prepare('SELECT id FROM audit_log ORDER BY id LIMIT 1').get() as unknown as { id: number };
    db.prepare("UPDATE audit_log SET action = 'tampered' WHERE id = ?").run(first.id);

    expect(await verifyAuditChain(database, adminId)).toBe(first.id);
  });
});

describe('閲覧と CSV 出力', () => {
  it('管理者は一覧と検索ができる', async () => {
    await request('/api/customers', adminCookie, { method: 'POST', body: JSON.stringify({ name: '顧客A' }) });
    await request('/api/settings', adminCookie, { method: 'PUT', body: JSON.stringify({ company_name: '事務所' }) });

    const all = (await (await request('/api/audit', adminCookie)).json()) as { rows: { entity: string }[] };
    expect(all.rows.length).toBeGreaterThanOrEqual(2);

    const filtered = (await (await request('/api/audit?entity=customer', adminCookie)).json()) as {
      rows: { entity: string }[];
    };
    expect(filtered.rows.every((row) => row.entity === 'customer')).toBe(true);
    expect(filtered.rows.length).toBeGreaterThan(0);
  });

  it('一般ユーザーは閲覧できない', async () => {
    expect((await request('/api/audit', memberCookie)).status).toBe(403);
    expect((await request('/api/audit/export', memberCookie)).status).toBe(403);
  });

  it('CSV は BOM 付きで、記録した操作を含む', async () => {
    await request('/api/customers', adminCookie, { method: 'POST', body: JSON.stringify({ name: '顧客A' }) });

    const response = await request('/api/audit/export', adminCookie);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/csv');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    // text() は BOM を落とすので、本文の確認はバイト列から。
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('customer');
    expect(text).toContain('admin@example.com');
  });
});

describe('data and audit atomicity', () => {
  it('監査ログを書けないときは設定・顧客の変更も残らない', async () => {
    // 監査 INSERT を失敗させて「変更だけ残る」不整合を再現する。
    db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit down'); END;");

    expect(
      (await request('/api/settings', adminCookie, { method: 'PUT', body: JSON.stringify({ company_name: '事務所' }) })).status,
    ).toBe(500);
    expect(
      (await request('/api/customers', adminCookie, { method: 'POST', body: JSON.stringify({ name: '顧客A' }) })).status,
    ).toBe(500);

    const settings = db.prepare('SELECT company_name FROM user_settings WHERE user_id = ?').get(adminId) as unknown as
      | { company_name: string }
      | undefined;
    expect(settings?.company_name ?? '').toBe('');
    const customers = db.prepare('SELECT COUNT(*) AS count FROM customers').get() as unknown as { count: number };
    expect(Number(customers.count)).toBe(0);

    db.exec('DROP TRIGGER fail_audit');
    // 直れば普通に保存でき、鎖も壊れていない。
    expect(
      (await request('/api/settings', adminCookie, { method: 'PUT', body: JSON.stringify({ company_name: '事務所' }) })).status,
    ).toBe(200);
    expect(await verifyAuditChain(database, adminId)).toBeNull();
  });
});

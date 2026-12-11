import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomerSnapshot } from '../shared/types';
import {
  createCustomer,
  createInvoice,
  createItem,
  duplicateInvoice,
  updateCustomer,
  updateItem,
  updateSettings,
  verifyAuditChain,
} from '../worker/repo';
import { createFirstAdmin } from '../worker/users';

/**
 * 設定・顧客・品目の保存も監査リースの中で監査ログを書く（issue #42）。
 *
 * 以前は請求書系と `recordAudit` だけがリースを取り、`updateSettings` / `createCustomer` /
 * `updateCustomer` / `createItem` / `updateItem` は素で `auditStatement` を呼んでいた。
 * 同じ利用者が顧客と品目を同時に保存すると、両方が同じ prev_hash を読み、鎖が分岐する。
 *
 * あわせて、新規請求書の初期発行日が日本時間であることを確かめる（Worker は UTC で動く）。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const EMAIL = 'admin@example.com';
const PASSWORD = 'Zx9-torikae-2026';

type SQLValue = string | number | bigint | null | Uint8Array;

interface BoundStatement {
  sql: string;
  values: SQLValue[];
}

let dir = '';
let db: DatabaseSync;
let database: D1Database;
let owner: number;

function execute(sql: string, values: SQLValue[]) {
  const result = db.prepare(sql).run(...values);
  return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
}

function d1(): D1Database {
  const statement = (sql: string, values: SQLValue[]) => ({
    sql,
    values,
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => execute(sql, values),
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    // D1 と同じく「まとめて実行」（文の間で別の保存を割り込ませない）。
    batch: async (statements: BoundStatement[]) => {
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

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-audit-entities-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1();
  owner = (await createFirstAdmin(database, PASSWORD_PEPPER, EMAIL, PASSWORD))!;
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const CUSTOMER: CustomerSnapshot = {
  name: '株式会社テスト',
  department: '',
  honorific: '御中',
  postal_code: '',
  address: '',
  email: '',
};

const ITEM = { name: '作業', unit: '式', unit_price: 10000, tax_rate: 10 };

describe('設定・顧客・品目の同時保存（issue #42）', () => {
  it('顧客と品目を同時に作っても、監査ログの鎖は分岐しない', async () => {
    // 監査リースが無いと、両方が同じ prev_hash を読んでから INSERT するため鎖が分岐する。
    const [customer, item] = await Promise.all([
      createCustomer(database, owner, CUSTOMER, EMAIL),
      createItem(database, owner, ITEM, EMAIL),
    ]);

    expect(customer.name).toBe(CUSTOMER.name);
    expect(item.name).toBe(ITEM.name);

    const rows = db.prepare('SELECT action, entity FROM audit_log ORDER BY id').all() as unknown as {
      action: string;
      entity: string;
    }[];
    expect(rows.map((row) => `${row.entity}:${row.action}`)).toEqual(['customer:create', 'item:create']);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('設定・顧客・品目の更新を同時に行っても、監査ログの鎖は分岐しない', async () => {
    const customer = await createCustomer(database, owner, CUSTOMER, EMAIL);
    const item = await createItem(database, owner, ITEM, EMAIL);

    const [settings, updatedCustomer, updatedItem] = await Promise.all([
      updateSettings(database, owner, { company_name: '自社' }, EMAIL),
      updateCustomer(database, owner, customer.id, { name: '株式会社テスト2' }, EMAIL),
      updateItem(database, owner, item.id, { unit_price: 12000 }, EMAIL),
    ]);

    expect(settings.company_name).toBe('自社');
    expect(updatedCustomer?.name).toBe('株式会社テスト2');
    expect(updatedItem?.unit_price).toBe(12000);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('請求書の作成と顧客の作成が重なっても、監査ログの鎖は分岐しない', async () => {
    await Promise.all([
      createInvoice(database, owner, '2026-12-08', EMAIL),
      createCustomer(database, owner, CUSTOMER, EMAIL),
    ]);

    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('操作が終わるとリースが解放される', async () => {
    await createCustomer(database, owner, CUSTOMER, EMAIL);
    const leases = db.prepare('SELECT COUNT(*) AS c FROM audit_lease').get() as unknown as { c: number };
    expect(leases.c).toBe(0);
  });
});

describe('新規請求書の初期発行日（日本時間）', () => {
  it('UTC の日付が前日でも、日本時間の日付で作る', async () => {
    // 2026-12-10 15:30 UTC = 2026-12-11 00:30 JST。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T15:30:00Z'));

    const invoice = await createInvoice(database, owner);

    expect(invoice.issue_date).toBe('2026-12-11');
    expect(invoice.due_date).toBe('2027-01-31');
    expect(invoice.number).toBe('202612-001');

    const copy = (await duplicateInvoice(database, owner, invoice.id))!;
    expect(copy.issue_date).toBe('2026-12-11');
  });
});

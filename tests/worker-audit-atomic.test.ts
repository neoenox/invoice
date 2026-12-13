import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createCustomer,
  createItem,
  getSettings,
  updateCustomer,
  updateItem,
  updateSettings,
  verifyAuditChain,
} from '../worker/repo';
import { createFirstAdmin, createUser, purgeUser, userDataCounts } from '../worker/users';

/**
 * 設定・顧客・品目の監査をリース内の単一 batch にする（issue #98）／ユーザー削除と監査を
 * 単一 batch にする（issue #97）。
 *
 * - データ変更と監査 INSERT を同じ batch（トランザクション）に入れる。監査 INSERT が
 *   失敗したらデータも残らない・変わらない。
 * - 変更は監査リースの中で行うので、同じ owner の並行更新でもハッシュ鎖が分岐しない。
 *
 * D1 は本物を使えないので、`node:sqlite` に最小アダプタを噛ませる。`batch` は D1 と同じく
 * 「BEGIN → 各文 → COMMIT、失敗したら ROLLBACK」で実行する。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const ADMIN_EMAIL = 'admin@example.com';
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
/** batch の途中で失敗させる文（SQL の部分一致）。null なら失敗させない。 */
let failOn: string | null;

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
    batch: async (statements: BoundStatement[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((entry) => {
          if (failOn && entry.sql.includes(failOn)) throw new Error(`D1_ERROR: injected failure (${failOn})`);
          return execute(entry.sql, entry.values);
        });
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

/** purgeUser に渡す最小の KV（このテストでは画像を持たない）。 */
const EMPTY_KV = {
  list: async () => ({ keys: [], list_complete: true }),
  delete: async () => undefined,
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-audit-atomic-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  failOn = null;
  database = d1();
  owner = (await createFirstAdmin(database, PASSWORD_PEPPER, ADMIN_EMAIL, PASSWORD))!;
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function count(table: 'customers' | 'items' | 'audit_log' | 'audit_lease' | 'user_settings' | 'users'): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as unknown as { count: number };
  return Number(row.count);
}

interface AuditRow {
  entity: string;
  entity_id: number | null;
  invoice_id: number | null;
  action: string;
  hash_input: string | null;
}

function auditRows(): AuditRow[] {
  return db
    .prepare('SELECT entity, entity_id, invoice_id, action, hash_input FROM audit_log ORDER BY id')
    .all() as unknown as AuditRow[];
}

const CUSTOMER = {
  name: '株式会社テスト',
  department: '',
  honorific: '御中',
  postal_code: '',
  address: '',
  email: '',
};

const ITEM = { name: '作業', unit: '式', unit_price: 10000, tax_rate: 10, tax_category: '' };

describe('設定の原子性', () => {
  it('設定の更新と監査を1つの batch で行い、鎖を検算できる', async () => {
    const updated = await updateSettings(database, owner, { company_name: '事務所', bank_info: '普通 123' }, ADMIN_EMAIL);

    expect(updated.company_name).toBe('事務所');
    expect(updated.bank_info).toBe('普通 123');
    // 未指定の項目は据え置き（COALESCE と同じ結果）。
    expect(updated.address).toBe('');
    expect(auditRows()).toHaveLength(1);
    expect(auditRows()[0]).toMatchObject({ entity: 'settings', action: 'update' });
    // id を後から埋める行ではないので hash_input は持たない（列から検算できる）。
    expect(auditRows()[0]!.hash_input).toBeNull();
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('税抜併記の設定は 0/1 で保存され、未指定なら据え置きになる', async () => {
    // 既定はオフ。
    expect((await getSettings(database, owner)).show_net_amount).toBe(0);

    const on = await updateSettings(database, owner, { show_net_amount: 1 }, ADMIN_EMAIL);
    expect(on.show_net_amount).toBe(1);
    expect((await getSettings(database, owner)).show_net_amount).toBe(1);

    // 他の項目を変えても、指定していないフラグは戻らない。
    const other = await updateSettings(database, owner, { company_name: '事務所' }, ADMIN_EMAIL);
    expect(other.show_net_amount).toBe(1);

    const off = await updateSettings(database, owner, { show_net_amount: 0 }, ADMIN_EMAIL);
    expect(off.show_net_amount).toBe(0);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('監査 INSERT が失敗したら設定は変わらない', async () => {
    await updateSettings(database, owner, { company_name: '事務所' }, ADMIN_EMAIL);
    failOn = 'INSERT INTO audit_log';

    await expect(
      updateSettings(database, owner, { company_name: '書き換え', logo_file: 'logo.png' }, ADMIN_EMAIL),
    ).rejects.toThrow(/injected failure/);

    failOn = null;
    const settings = await getSettings(database, owner);
    expect(settings.company_name).toBe('事務所');
    expect(settings.logo_file).toBeNull();
    expect(count('audit_log')).toBe(1);
    // 失敗してもリースは解放する（次の操作が詰まらない）。
    expect(count('audit_lease')).toBe(0);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('監査 INSERT が失敗したら、設定の行そのものも作らない', async () => {
    failOn = 'INSERT INTO audit_log';

    await expect(updateSettings(database, owner, { company_name: '事務所' }, ADMIN_EMAIL)).rejects.toThrow(
      /injected failure/,
    );

    failOn = null;
    expect(count('user_settings')).toBe(0);
    expect(count('audit_log')).toBe(0);
  });
});

describe('顧客の原子性', () => {
  it('顧客の作成と監査を1つの batch で行い、entity_id を id で埋める', async () => {
    const created = await createCustomer(database, owner, CUSTOMER, ADMIN_EMAIL);

    expect(count('customers')).toBe(1);
    const [row] = auditRows();
    expect(row).toMatchObject({ entity: 'customer', entity_id: created.id, invoice_id: created.id, action: 'create' });
    // 顧客 id は INSERT の後でしか分からないので、id 抜きのハッシュ入力を残す（請求書と同じ方式）。
    expect(row!.hash_input).not.toBeNull();
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('監査 INSERT が失敗したら顧客を作らない', async () => {
    failOn = 'INSERT INTO audit_log';

    await expect(createCustomer(database, owner, CUSTOMER, ADMIN_EMAIL)).rejects.toThrow(/injected failure/);

    failOn = null;
    expect(count('customers')).toBe(0);
    expect(count('audit_log')).toBe(0);
  });

  it('顧客の更新と監査を1つの batch で行う', async () => {
    const created = await createCustomer(database, owner, CUSTOMER, ADMIN_EMAIL);

    const updated = await updateCustomer(database, owner, created.id, { name: '株式会社テスト2', is_archived: 1 }, ADMIN_EMAIL);

    expect(updated).toMatchObject({ name: '株式会社テスト2', is_archived: 1 });
    const update = auditRows().find((row) => row.action === 'update');
    expect(update).toMatchObject({ entity: 'customer', entity_id: created.id });
    expect(update!.hash_input).toBeNull();
    // 監査の「変更後」は実際に保存された行と同じ。
    const after = db.prepare("SELECT after_json FROM audit_log WHERE action = 'update'").get() as unknown as {
      after_json: string;
    };
    expect(JSON.parse(after.after_json)).toMatchObject({ id: created.id, name: '株式会社テスト2', is_archived: 1 });
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('監査 INSERT が失敗したら顧客は変わらない', async () => {
    const created = await createCustomer(database, owner, CUSTOMER, ADMIN_EMAIL);
    failOn = 'INSERT INTO audit_log';

    await expect(updateCustomer(database, owner, created.id, { name: '書き換え' }, ADMIN_EMAIL)).rejects.toThrow(
      /injected failure/,
    );

    failOn = null;
    const row = db.prepare('SELECT name FROM customers WHERE id = ?').get(created.id) as unknown as { name: string };
    expect(row.name).toBe(CUSTOMER.name);
    expect(count('audit_log')).toBe(1);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('無い顧客は更新せず null（監査も増やさない）', async () => {
    expect(await updateCustomer(database, owner, 999, { name: 'x' }, ADMIN_EMAIL)).toBeNull();
    expect(count('audit_log')).toBe(0);
  });
});

describe('品目の原子性', () => {
  it('品目の作成と監査を1つの batch で行い、entity_id を id で埋める', async () => {
    const created = await createItem(database, owner, ITEM, ADMIN_EMAIL);

    expect(count('items')).toBe(1);
    const [row] = auditRows();
    expect(row).toMatchObject({ entity: 'item', entity_id: created.id, invoice_id: created.id, action: 'create' });
    expect(row!.hash_input).not.toBeNull();
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('監査 INSERT が失敗したら品目を作らない', async () => {
    failOn = 'INSERT INTO audit_log';

    await expect(createItem(database, owner, ITEM, ADMIN_EMAIL)).rejects.toThrow(/injected failure/);

    failOn = null;
    expect(count('items')).toBe(0);
    expect(count('audit_log')).toBe(0);
  });

  it('品目の更新と監査を1つの batch で行う（税率0%なら区分を残す）', async () => {
    const created = await createItem(database, owner, { ...ITEM, tax_rate: 0, tax_category: '非課税' }, ADMIN_EMAIL);

    const updated = await updateItem(database, owner, created.id, { unit_price: 500, tax_category: '免税' }, ADMIN_EMAIL);

    expect(updated).toMatchObject({ unit_price: 500, tax_rate: 0, tax_category: '免税' });
    const after = db.prepare("SELECT after_json FROM audit_log WHERE action = 'update'").get() as unknown as {
      after_json: string;
    };
    expect(JSON.parse(after.after_json)).toMatchObject({ unit_price: 500, tax_rate: 0, tax_category: '免税' });
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('税率を 0% 以外にすると税区分は空になる（UPDATE と同じ結果を監査に残す）', async () => {
    const created = await createItem(database, owner, { ...ITEM, tax_rate: 0, tax_category: '非課税' }, ADMIN_EMAIL);

    const updated = await updateItem(database, owner, created.id, { tax_rate: 8 }, ADMIN_EMAIL);

    expect(updated).toMatchObject({ tax_rate: 8, tax_category: '' });
    const after = db.prepare("SELECT after_json FROM audit_log WHERE action = 'update'").get() as unknown as {
      after_json: string;
    };
    expect(JSON.parse(after.after_json)).toMatchObject({ tax_rate: 8, tax_category: '' });
  });

  it('監査 INSERT が失敗したら品目は変わらない', async () => {
    const created = await createItem(database, owner, ITEM, ADMIN_EMAIL);
    failOn = 'INSERT INTO audit_log';

    await expect(updateItem(database, owner, created.id, { unit_price: 1 }, ADMIN_EMAIL)).rejects.toThrow(
      /injected failure/,
    );

    failOn = null;
    const row = db.prepare('SELECT unit_price FROM items WHERE id = ?').get(created.id) as unknown as {
      unit_price: number;
    };
    expect(row.unit_price).toBe(ITEM.unit_price);
    expect(count('audit_log')).toBe(1);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });
});

describe('ユーザー削除の原子性（issue #97）', () => {
  it('削除と監査を1つの batch で行い、監査は管理者の鎖に残る', async () => {
    const target = await createUser(database, PASSWORD_PEPPER, 'target@example.com', PASSWORD, 'user', 'active');
    const counts = await userDataCounts(database, target);

    const purged = await purgeUser(database, EMPTY_KV, target, 'target@example.com', owner);

    expect(purged).toMatchObject({ ...counts, assetsFailed: [] });
    expect(count('users')).toBe(1);
    expect(auditRows()).toHaveLength(1);
    expect(auditRows()[0]).toMatchObject({ entity: 'user', entity_id: target, invoice_id: null, action: 'delete' });
    const row = db.prepare("SELECT owner_id, actor, after_json FROM audit_log WHERE action = 'delete'").get() as unknown as {
      owner_id: number;
      actor: string;
      after_json: string;
    };
    expect(row.owner_id).toBe(owner);
    expect(row.actor).toBe(ADMIN_EMAIL);
    expect(JSON.parse(row.after_json)).toMatchObject({ email: 'target@example.com', ...counts });
    expect(await verifyAuditChain(database, owner)).toBeNull();
    // リースは残さない（監査対象のぶんも掃除する）。
    expect(count('audit_lease')).toBe(0);
  });

  it('監査 INSERT が失敗したらユーザーもデータも残る', async () => {
    const target = await createUser(database, PASSWORD_PEPPER, 'target@example.com', PASSWORD, 'user', 'active');
    await createCustomer(database, owner, CUSTOMER, ADMIN_EMAIL);
    const customer = await createCustomer(database, target, CUSTOMER, 'target@example.com');
    const auditBefore = count('audit_log');
    failOn = 'INSERT INTO audit_log';

    await expect(purgeUser(database, EMPTY_KV, target, 'target@example.com', owner)).rejects.toThrow(
      /injected failure/,
    );

    failOn = null;
    expect(count('users')).toBe(2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM customers WHERE id = ?').get(customer.id)).toEqual({ n: 1 });
    expect(count('audit_log')).toBe(auditBefore);
    // 失敗してもリースは解放する。
    expect(count('audit_lease')).toBe(0);
    expect(await verifyAuditChain(database, owner)).toBeNull();
    expect(await verifyAuditChain(database, target)).toBeNull();
  });

  it('actor を渡さない直接呼び出しは監査を書かない（従来の挙動）', async () => {
    const target = await createUser(database, PASSWORD_PEPPER, 'target@example.com', PASSWORD, 'user', 'active');

    await purgeUser(database, EMPTY_KV, target, 'target@example.com');

    expect(count('users')).toBe(1);
    expect(count('audit_log')).toBe(0);
  });
});

describe('並行更新', () => {
  it('同じ owner で設定・顧客・品目を同時に更新しても、鎖が分岐しない', async () => {
    const customer = await createCustomer(database, owner, CUSTOMER, ADMIN_EMAIL);
    const item = await createItem(database, owner, ITEM, ADMIN_EMAIL);
    const auditBefore = count('audit_log');

    const [settings, updatedCustomer, updatedItem] = await Promise.all([
      updateSettings(database, owner, { company_name: '同時更新' }, ADMIN_EMAIL),
      updateCustomer(database, owner, customer.id, { name: '同時更新' }, ADMIN_EMAIL),
      updateItem(database, owner, item.id, { unit_price: 20_000 }, ADMIN_EMAIL),
    ]);

    expect(settings.company_name).toBe('同時更新');
    expect(updatedCustomer).toMatchObject({ name: '同時更新' });
    expect(updatedItem).toMatchObject({ unit_price: 20_000 });
    expect(count('audit_log')).toBe(auditBefore + 3);
    // 監査リースで直列化しているので prev_hash の親は1つ（分岐しない）。
    expect(await verifyAuditChain(database, owner)).toBeNull();
    expect(count('audit_lease')).toBe(0);
  });

  it('同じ owner で顧客を同時に作っても、鎖が分岐しない', async () => {
    const created = await Promise.all([
      createCustomer(database, owner, { ...CUSTOMER, name: 'A' }, ADMIN_EMAIL),
      createCustomer(database, owner, { ...CUSTOMER, name: 'B' }, ADMIN_EMAIL),
    ]);

    expect(created.map((row) => row.name).sort()).toEqual(['A', 'B']);
    const rows = auditRows();
    expect(rows.map((row) => row.entity_id)).toEqual(created.map((row) => row.id).sort((a, b) => a - b));
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });
});

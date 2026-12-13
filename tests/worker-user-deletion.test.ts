import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, KVNamespace } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { purgeUser } from '../worker/users';
import { app } from '../worker/worker';

/**
 * ユーザー削除の方針（issue #9）を確かめる。
 *
 * 「完全削除」＝ユーザー行・請求書・明細・顧客・品目・設定・KV の画像と発行 PDF を消す。
 * 監査ログは残す（誰がいつ何を消したかの記録）。SQL は本物の SQLite に migrations を適用して検証する。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const SESSION_SECRET = 'test-session-secret';
const PASSWORD_PEPPER = 'test-pepper';

function migrationFiles(): string[] {
  return fs
    .readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

function applyMigrations(db: DatabaseSync): void {
  for (const name of migrationFiles()) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, name), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

type SQLValue = string | number | bigint | null | Uint8Array;

interface Prepared {
  sql: string;
  values: SQLValue[];
  bind: (...bound: unknown[]) => Prepared;
  first: <T,>() => Promise<T | null>;
  all: <T,>() => Promise<{ results: T[] }>;
  run: () => Promise<{ meta: { changes: number; last_row_id: number } }>;
}

/** node:sqlite を D1 の形で使う（batch はトランザクションで実行する）。 */
function d1(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: SQLValue[]): Prepared => ({
    sql,
    values,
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
    batch: async (statements: Prepared[]) => {
      db.exec('BEGIN');
      try {
        const results: { meta: { changes: number; last_row_id: number } }[] = [];
        for (const item of statements) results.push(await item.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

interface MemoryKV {
  store: Map<string, string>;
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

function memoryKv(seed: Record<string, string> = {}): MemoryKV {
  const store = new Map(Object.entries(seed));
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    put: async (key, value) => {
      store.set(key, value);
    },
    delete: async (key) => {
      store.delete(key);
    },
    list: async (options = {}) => {
      const prefix = options.prefix ?? '';
      const names = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
      return { keys: names.map((name) => ({ name })), list_complete: true };
    },
  };
}

let dir = '';
let db: DatabaseSync;
let kv: MemoryKV;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-deletion-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  applyMigrations(db);
  kv = memoryKv();

  // ユーザー 1 = 操作する管理者、2 = 削除対象、3 = 巻き添えにならない人。
  const insertUser = db.prepare(
    'INSERT INTO users (email, salt, password_hash, created_at, role, status) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insertUser.run('admin@example.com', 'salt', 'hash', '2026-01-01T00:00:00.000Z', 'admin', 'active');
  insertUser.run('target@example.com', 'salt', 'hash', '2026-01-02T00:00:00.000Z', 'user', 'active');
  insertUser.run('other@example.com', 'salt', 'hash', '2026-01-03T00:00:00.000Z', 'user', 'active');

  const insertCustomer = db.prepare('INSERT INTO customers (name, created_at, owner_id) VALUES (?, ?, ?)');
  insertCustomer.run('対象の顧客', '2026-01-02T00:00:00.000Z', 2);
  insertCustomer.run('残す顧客', '2026-01-03T00:00:00.000Z', 3);

  const insertItem = db.prepare(
    'INSERT INTO items (name, unit, unit_price, tax_rate, created_at, owner_id) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insertItem.run('対象の品目', '式', 1000, 10, '2026-01-02T00:00:00.000Z', 2);
  insertItem.run('残す品目', '式', 2000, 10, '2026-01-03T00:00:00.000Z', 3);

  const insertInvoice = db.prepare(
    `INSERT INTO invoices (number, issue_date, due_date, status, customer_json, note, created_at, updated_at, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertInvoice.run(
    'T-0001',
    '2026-01-02',
    '2026-01-31',
    'issued',
    JSON.stringify({ name: '対象の顧客', honorific: '御中' }),
    '',
    '2026-01-02T00:00:00.000Z',
    '2026-01-02T00:00:00.000Z',
    2,
  );
  insertInvoice.run(
    'O-0001',
    '2026-01-03',
    '2026-01-31',
    'draft',
    JSON.stringify({ name: '残す顧客', honorific: '御中' }),
    '',
    '2026-01-03T00:00:00.000Z',
    '2026-01-03T00:00:00.000Z',
    3,
  );

  const targetInvoice = db.prepare('SELECT id FROM invoices WHERE owner_id = 2').get() as { id: number };
  const otherInvoice = db.prepare('SELECT id FROM invoices WHERE owner_id = 3').get() as { id: number };
  const insertLine = db.prepare(
    'INSERT INTO invoice_lines (invoice_id, position, name, quantity_milli, unit, unit_price, tax_rate) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insertLine.run(targetInvoice.id, 0, '対象の明細', 1000, '式', 1000, 10);
  insertLine.run(otherInvoice.id, 0, '残す明細', 1000, '式', 2000, 10);

  const insertSettings = db.prepare('INSERT INTO user_settings (user_id, company_name) VALUES (?, ?)');
  insertSettings.run(2, '対象の会社');
  insertSettings.run(3, '残す会社');

  // 監査ログは削除後も残ることを確かめるため、対象ユーザーの行も入れておく。
  db.prepare(
    "INSERT INTO audit_log (owner_id, entity, entity_id, action, at) VALUES (?, 'user', ?, 'approve', ?)",
  ).run(2, 2, '2026-01-02T00:00:00.000Z');

  // KV: 対象と残す人の画像・発行 PDF。ログイン失敗カウンタは D1（login_failures）に移った。
  kv.store.set('image/2/logo.png', 'target-logo');
  kv.store.set('issued/2/1/hash-target.pdf', 'target-pdf');
  kv.store.set('image/3/logo.png', 'other-logo');
  kv.store.set('issued/3/2/hash-other.pdf', 'other-pdf');

  // 失敗カウンタは「メール + IP」単位（#120）。削除ではメールの全 IP 分を消す。
  db.prepare('INSERT INTO login_failures (email, ip, count, expires_at) VALUES (?, ?, ?, ?)').run(
    'target@example.com',
    '203.0.113.9',
    3,
    Date.now() + 900_000,
  );
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fakeEnv(): Env {
  return {
    DB: d1(db),
    ASSETS_KV: kv as unknown as KVNamespace,
    ASSETS: { fetch: async () => new Response('app') },
    BROWSER: {},
    ENVIRONMENT: 'production',
    PASSWORD_PEPPER,
    SESSION_SECRET,
  } as unknown as Env;
}

async function cookieFor(userId: number): Promise<string> {
  const dummy = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  const setCookie = await sessionCookie(dummy, userId);
  return setCookie.split(';')[0] ?? '';
}

function deleteUser(env: Env, userId: number, cookie: string) {
  return app.request(
    `https://invoice.example.com/api/users/${userId}`,
    { method: 'DELETE', headers: { Cookie: cookie } },
    env,
  );
}

describe('ユーザー削除', () => {
  it('データと KV を完全に削除し、監査ログだけを残す', async () => {
    const response = await deleteUser(fakeEnv(), 2, await cookieFor(1));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      users: { id: number }[];
      purge: { invoices: number; invoiceLines: number; customers: number; items: number; assetsFailed: string[] };
    };
    expect(body.users.map((user) => user.id)).toEqual([1, 3]);
    expect(body.purge).toMatchObject({ invoices: 1, invoiceLines: 1, customers: 1, items: 1, assetsFailed: [] });

    expect(db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = 2').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE owner_id = 2').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM customers WHERE owner_id = 2').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM items WHERE owner_id = 2').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_settings WHERE user_id = 2').get()).toEqual({ n: 0 });
    // 明細は請求書ごと消える（孤児の invoice_lines を残さない）。
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoice_lines').get()).toEqual({ n: 1 });

    // 別のユーザーのデータは無傷。
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE owner_id = 3').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_settings WHERE user_id = 3').get()).toEqual({ n: 1 });

    // ログイン失敗カウンタ（D1）も消える。
    expect(db.prepare('SELECT COUNT(*) AS n FROM login_failures').get()).toEqual({ n: 0 });

    // KV も対象ユーザーのぶんだけ消える。
    expect([...kv.store.keys()]).toEqual(['image/3/logo.png', 'issued/3/2/hash-other.pdf']);

    // 監査ログは残り、削除の記録が入る。
    const audits = db
      .prepare("SELECT owner_id, entity, entity_id, action, after_json FROM audit_log ORDER BY id")
      .all() as { owner_id: number; entity: string; entity_id: number; action: string; after_json: string }[];
    expect(audits.some((row) => row.owner_id === 2 && row.action === 'approve')).toBe(true);
    const deletion = audits.find((row) => row.action === 'delete');
    expect(deletion).toMatchObject({ owner_id: 1, entity: 'user', entity_id: 2 });
    // 監査は削除と同じ batch（issue #97）なので、batch の後にしか分からない assetsFailed は含めない。
    // 残骸のキーは応答（`purge.assetsFailed`）で分かる。
    expect(JSON.parse(deletion?.after_json ?? '{}')).toMatchObject({
      email: 'target@example.com',
      invoices: 1,
      invoiceLines: 1,
      customers: 1,
      items: 1,
    });
  });

  it('存在しないユーザーは 404（データを消さない）', async () => {
    const response = await deleteUser(fakeEnv(), 99, await cookieFor(1));
    expect(response.status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 3 });
    expect(kv.store.size).toBe(4);
  });

  it('自分自身は削除できない', async () => {
    const response = await deleteUser(fakeEnv(), 1, await cookieFor(1));
    expect(response.status).toBe(400);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 3 });
  });

  it('最後の1人は削除しない（直接呼んでも null）', async () => {
    db.prepare('DELETE FROM user_settings WHERE user_id IN (2, 3)').run();
    db.prepare('DELETE FROM invoices').run();
    db.prepare('DELETE FROM customers').run();
    db.prepare('DELETE FROM items').run();
    db.prepare('DELETE FROM users WHERE id IN (2, 3)').run();

    const result = await purgeUser(d1(db), kv, 1, 'admin@example.com');
    expect(result).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });

  it('KV の削除が失敗しても D1 は消し切り、失敗キーを返す', async () => {
    kv.delete = async (key: string) => {
      if (key.startsWith('image/2/')) throw new Error('KV down');
      kv.store.delete(key);
    };
    const result = await purgeUser(d1(db), kv, 2, 'target@example.com');
    expect(result?.assetsFailed).toEqual(['image/2/logo.png']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = 2').get()).toEqual({ n: 0 });
  });

  it('D1 の削除が失敗したら KV は触らない（issue #48）', async () => {
    const failing = {
      ...d1(db),
      batch: async () => {
        throw new Error('D1 down');
      },
    } as unknown as D1Database;
    const before = [...kv.store.keys()].sort();

    await expect(purgeUser(failing, kv, 2, 'target@example.com')).rejects.toThrow('D1 down');

    // KV を先に消していたら、D1 の失敗でログインできないアカウントだけが残る。
    expect([...kv.store.keys()].sort()).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = 2').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE owner_id = 2').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM login_failures').get()).toEqual({ n: 1 });
  });

  it('KV の削除が失敗しても、応答で失敗キーが分かる（issue #48）', async () => {
    kv.delete = async (key: string) => {
      if (key.startsWith('image/2/')) throw new Error('KV down');
      kv.store.delete(key);
    };

    const response = await deleteUser(fakeEnv(), 2, await cookieFor(1));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { users: { id: number }[]; purge: { assetsFailed: string[] } };
    expect(body.users.map((user) => user.id)).toEqual([1, 3]);
    expect(body.purge.assetsFailed).toEqual(['image/2/logo.png']);

    // ユーザーは消えており、残ったのは消せなかったキーだけ。
    expect(db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = 2').get()).toEqual({ n: 0 });
    expect([...kv.store.keys()].sort()).toEqual(['image/2/logo.png', 'image/3/logo.png', 'issued/3/2/hash-other.pdf']);
  });

  it('二重に実行しても壊れない（件数は 0 になり、失敗キーも出ない）', async () => {
    const first = await purgeUser(d1(db), kv, 2, 'target@example.com');
    expect(first?.assetsFailed).toEqual([]);

    const second = await purgeUser(d1(db), kv, 2, 'target@example.com');
    expect(second).toMatchObject({ invoices: 0, invoiceLines: 0, customers: 0, items: 0, assetsFailed: [] });

    // 残す人のデータは無傷で、対象のデータも残っていない。
    expect(db.prepare('SELECT id FROM users ORDER BY id').all()).toEqual([{ id: 1 }, { id: 3 }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE owner_id = 3').get()).toEqual({ n: 1 });
    expect([...kv.store.keys()].sort()).toEqual(['image/3/logo.png', 'issued/3/2/hash-other.pdf']);
  });
});

describe('最後の管理者を消せない（#115）', () => {
  it('DB レベルで最後の管理者の削除を拒否する（トリガ）', () => {
    // 管理者は id=2 だけにする。
    db.prepare("UPDATE users SET role = 'user' WHERE id = 1").run();
    db.prepare("UPDATE users SET role = 'admin' WHERE id = 2").run();

    // 管理者は1人だけなので、直接 DELETE しても ABORT する。
    expect(() => db.prepare('DELETE FROM users WHERE id = 2').run()).toThrow(/last_admin/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).toEqual({ n: 1 });
  });

  it('管理者が2人なら1人は消せて、最後の1人は残る', () => {
    db.prepare("UPDATE users SET role = 'admin' WHERE id IN (1, 2)").run();

    db.prepare('DELETE FROM users WHERE id = 2').run();
    expect(() => db.prepare('DELETE FROM users WHERE id = 1').run()).toThrow(/last_admin/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get()).toEqual({ n: 1 });
  });

  it('purgeUser は最後の管理者を消さず、対象のデータも巻き戻す', async () => {
    // 管理者は id=2 だけ。id=1 と id=3 は一般ユーザー。
    db.prepare("UPDATE users SET role = 'user' WHERE id = 1").run();
    db.prepare("UPDATE users SET role = 'admin' WHERE id = 2").run();

    const result = await purgeUser(d1(db), kv, 2, 'target@example.com', 1);

    expect(result).toBeNull();
    // ユーザーも、同じ batch で消すはずだった請求書も残る。
    expect(db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = 2').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE owner_id = 2').get()).toEqual({ n: 1 });
  });
});

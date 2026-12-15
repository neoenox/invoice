import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../worker/env';
import { sessionCookie } from '../worker/gate';
import { app } from '../worker/worker';

/**
 * 更新系の入力検証と、内部エラーの非公開（issue #22）、ユーザー一覧の権限（issue #13）。
 */

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');
const PASSWORD_PEPPER = 'test-pepper';
const SESSION_SECRET = 'test-session-secret';

type SQLValue = string | number | bigint | null | Uint8Array;

function d1(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: SQLValue[]) => ({
    bind: (...bound: unknown[]) => statement(sql, bound as SQLValue[]),
    first: async <T,>() => (db.prepare(sql).get(...values) as T | undefined) ?? null,
    all: async <T,>() => ({ results: db.prepare(sql).all(...values) as T[] }),
    run: async () => {
      const result = db.prepare(sql).run(...values);
      return { meta: { changes: Number(result.changes), last_insert_rowid: undefined, last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    // repo は明細の入れ替えを batch でまとめる。順に実行し、失敗したら巻き戻す。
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

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-p2-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  database = d1(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function addUser(email: string, role: 'admin' | 'user' = 'user', status: 'active' | 'pending' = 'active'): number {
  const result = db
    .prepare("INSERT INTO users (email, salt, password_hash, created_at, role, status) VALUES (?, 'pbkdf2', 'x', ?, ?, ?)")
    .run(email, new Date().toISOString(), role, status);
  return Number(result.lastInsertRowid);
}

function env(overrides: Partial<Env> = {}): Env {
  return {
    DB: database,
    ASSETS_KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } }) },
    BROWSER: {},
    PASSWORD_PEPPER,
    SESSION_SECRET,
    ...overrides,
  } as unknown as Env;
}

async function cookieFor(userId: number): Promise<string> {
  const dummy = { env: { SESSION_SECRET } } as unknown as Context<{ Bindings: Env }>;
  return (await sessionCookie(dummy, userId)).split(';')[0] ?? '';
}

async function send(
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  path: string,
  userId: number,
  body?: unknown,
  overrides: Partial<Env> = {},
): Promise<Response> {
  return app.request(
    `https://invoice.example.com${path}`,
    {
      method,
      headers: { Cookie: await cookieFor(userId), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env(overrides),
  );
}

function addCustomer(owner: number, name = '株式会社テスト'): number {
  const result = db
    .prepare(
      "INSERT INTO customers (owner_id, name, department, honorific, postal_code, address, email, is_archived, created_at) VALUES (?, ?, '', '御中', '', '', '', 0, ?)",
    )
    .run(owner, name, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

function addItem(owner: number, name = '作業'): number {
  const result = db
    .prepare(
      "INSERT INTO items (owner_id, name, unit, unit_price, tax_rate, is_archived, created_at) VALUES (?, ?, '式', 1000, 10, 0, ?)",
    )
    .run(owner, name, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

/** `shouldFail` が真の SQL だけ失敗させる D1（認証のユーザー照会は通す）。 */
function failingDb(shouldFail: (sql: string) => boolean, error: Error): D1Database {
  const inner = d1(db);
  const fail = {
    bind: () => fail,
    first: async () => {
      throw error;
    },
    all: async () => {
      throw error;
    },
    run: async () => {
      throw error;
    },
  };
  return {
    prepare: (sql: string) => (shouldFail(sql) ? fail : inner.prepare(sql)),
  } as unknown as D1Database;
}

describe('PUT の入力検証（POST と揃える）', () => {
  it('顧客の敬称はホワイトリスト外なら御中にし、文字数は作成時と同じ上限にする', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const id = addCustomer(userId);
    const response = await send('PUT', `/api/customers/${id}`, userId, {
      name: 'あ'.repeat(300),
      department: 'い'.repeat(300),
      honorific: 'です',
    });
    expect(response.status).toBe(200);

    const row = db.prepare('SELECT name, department, honorific FROM customers WHERE id = ?').get(id) as unknown as {
      name: string;
      department: string;
      honorific: string;
    };
    expect(row.name).toHaveLength(200);
    expect(row.department).toHaveLength(200);
    expect(row.honorific).toBe('御中');
  });

  it('顧客名を空にした更新は 400', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const id = addCustomer(userId);
    const response = await send('PUT', `/api/customers/${id}`, userId, { name: '   ' });
    expect(response.status).toBe(400);
  });

  it('品目の単価は上限でクランプし、単位は20文字までにする', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const id = addItem(userId);
    const response = await send('PUT', `/api/items/${id}`, userId, {
      unit_price: 10 ** 16,
      unit: 'う'.repeat(50),
    });
    expect(response.status).toBe(200);

    const row = db.prepare('SELECT unit_price, unit FROM items WHERE id = ?').get(id) as unknown as {
      unit_price: number;
      unit: string;
    };
    expect(row.unit_price).toBe(999_999_999_999);
    expect(row.unit).toHaveLength(20);
  });

  it('品目名を空にした更新は 400', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const id = addItem(userId);
    expect((await send('PUT', `/api/items/${id}`, userId, { name: '' })).status).toBe(400);
  });
});

describe('内部エラーを応答に出さない', () => {
  it('想定外の例外は汎用文言の 500 にする', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const broken = failingDb((sql) => /FROM invoices/.test(sql), new Error('D1_ERROR: no such table: secret_audit_log'));

    const response = await send('GET', '/api/invoices', userId, undefined, { DB: broken });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).not.toContain('secret_audit_log');
    expect(body.error).not.toContain('D1_ERROR');
    expect(body.error).toContain('サーバーエラー');
  });

  it('一意制約違反は 409 の汎用文言にする（制約名を出さない）', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const broken = failingDb(
      (sql) => /FROM invoices|INSERT INTO invoices/.test(sql),
      new Error('D1_ERROR: UNIQUE constraint failed: invoices.owner_id, invoices.number'),
    );

    const response = await send('GET', '/api/invoices', userId, undefined, { DB: broken });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).not.toContain('invoices.owner_id');
    expect(body.error).not.toContain('UNIQUE');
  });
});

describe('ユーザー一覧の権限（#13）', () => {
  it('一般ユーザーには自分だけを返す', async () => {
    const adminId = addUser('admin@example.com', 'admin');
    const userId = addUser('member@example.com', 'user');
    addUser('other@example.com', 'user');

    const response = await send('GET', '/api/users', userId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      me: number;
      isAdmin: boolean;
      users: { id: number; email: string }[];
    };
    expect(body.isAdmin).toBe(false);
    expect(body.me).toBe(userId);
    expect(body.users.map((user) => user.email)).toEqual(['member@example.com']);
    expect(body.users.map((user) => user.email)).not.toContain('admin@example.com');
    expect(adminId).toBeGreaterThan(0);
  });

  it('管理者は全件を取得できる', async () => {
    const adminId = addUser('admin@example.com', 'admin');
    addUser('member@example.com', 'user');
    addUser('pending@example.com', 'user', 'pending');

    const response = await send('GET', '/api/users', adminId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { isAdmin: boolean; users: unknown[] };
    expect(body.isAdmin).toBe(true);
    expect(body.users).toHaveLength(3);
  });

  it('承認・削除は引き続き管理者のみ', async () => {
    addUser('admin@example.com', 'admin');
    const userId = addUser('member@example.com', 'user');
    const pendingId = addUser('pending@example.com', 'user', 'pending');

    expect((await send('POST', `/api/users/${pendingId}/approve`, userId, {})).status).toBe(403);
    expect((await send('DELETE', `/api/users/${pendingId}`, userId)).status).toBe(403);
  });
});

describe('クロスサイトからの状態変更を拒否する（#14）', () => {
  const loginForm = 'email=admin%40example.com&password=wrong-password-1';

  it('別オリジンからのフォーム POST は 403', async () => {
    addUser('admin@example.com', 'admin');
    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example.com' },
        body: loginForm,
      },
      env(),
    );
    expect(response.status).toBe(403);
  });

  it('Sec-Fetch-Site: cross-site の POST は 403', async () => {
    addUser('admin@example.com', 'admin');
    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: loginForm,
      },
      env(),
    );
    expect(response.status).toBe(403);
  });

  it('同一オリジンからのフォーム POST は通る（認証の判定まで進む）', async () => {
    addUser('admin@example.com', 'admin');
    const response = await app.request(
      'https://invoice.example.com/api/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://invoice.example.com',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: loginForm,
      },
      env(),
    );
    expect(response.status).toBe(303);
  });

  it('GET は Origin / Sec-Fetch-Site が付いていても通す', async () => {
    const response = await app.request(
      'https://invoice.example.com/api/auth/status',
      { headers: { Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' } },
      env(),
    );
    expect(response.status).toBe(200);
  });
});

describe('適格請求書の入力（#20）', () => {
  it('登録番号が T + 13桁でなければ 400', async () => {
    const userId = addUser('admin@example.com', 'admin');
    for (const value of ['1234567890123', 'T123', 'T12345678901224', 'X1234567890123', 'T1234567890123']) {
      const response = await send('PUT', '/api/settings', userId, { registration_no: value });
      expect(response.status).toBe(400);
    }
  });

  it('全角の T と数字は半角に揃えて保存する', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const response = await send('PUT', '/api/settings', userId, { registration_no: 'ｔ１２３４５６７８９０１２２' });
    expect(response.status).toBe(200);

    const row = db.prepare('SELECT registration_no FROM user_settings WHERE user_id = ?').get(userId) as unknown as {
      registration_no: string;
    };
    expect(row.registration_no).toBe('T1234567890122');
  });

  it('検査用数字が合わない登録番号は 400（#117）', async () => {
    const userId = addUser('admin@example.com', 'admin');
    // 基礎番号 234567890122 の検査用数字は 1。先頭を 0 にすると合わない。
    const response = await send('PUT', '/api/settings', userId, { registration_no: 'T0234567890122' });

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain('登録番号');
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_settings WHERE user_id = ?').get(userId)).toEqual({ n: 0 });
  });

  it('公式の検査用数字で有効な登録番号を保存できる（P2-01）', async () => {
    const userId = addUser('admin@example.com', 'admin');
    // 旧実装（末尾基準）では拒否されていたが、公式仕様では有効な番号。
    for (const value of ['T2982642521100', 'T8700110005901']) {
      const response = await send('PUT', '/api/settings', userId, { registration_no: value });
      expect(response.status).toBe(200);
    }
    const row = db.prepare('SELECT registration_no FROM user_settings WHERE user_id = ?').get(userId) as unknown as {
      registration_no: string;
    };
    expect(row.registration_no).toBe('T8700110005901');
  });

  it('空の登録番号は許す（未登録事業者）', async () => {
    const userId = addUser('admin@example.com', 'admin');
    expect((await send('PUT', '/api/settings', userId, { registration_no: '' })).status).toBe(200);
  });

  it('0% の税区分は保存し、課税行の税区分は空に揃える', async () => {
    const userId = addUser('admin@example.com', 'admin');
    const created = (await (await send('POST', '/api/invoices', userId)).json()) as { id: number; number: string };

    const saved = await send('PUT', `/api/invoices/${created.id}`, userId, {
      number: created.number,
      issue_date: '2026-12-08',
      customer: { name: 'テスト' },
      lines: [
        { name: '免税品', quantity_milli: 1000, unit_price: 1000, tax_rate: 0, tax_category: '免税' },
        { name: '課税品', quantity_milli: 1000, unit_price: 1000, tax_rate: 10, tax_category: '免税' },
        { name: '不正な区分', quantity_milli: 1000, unit_price: 1000, tax_rate: 0, tax_category: 'でたらめ' },
      ],
    });
    expect(saved.status).toBe(200);

    const fetched = (await (await send('GET', `/api/invoices/${created.id}`, userId)).json()) as {
      lines: { name: string; tax_category?: string }[];
    };
    expect(fetched.lines.map((line) => line.tax_category)).toEqual(['免税', '', '']);
  });
});

describe('品目の税区分（#75）', () => {
  it('0% の税区分を作成・更新でき、課税に変えると空になる', async () => {
    const owner = addUser('items-owner@example.com', 'admin');
    const created = await send('POST', '/api/items', owner, {
      name: '送料',
      unit: '式',
      unit_price: 500,
      tax_rate: 0,
      tax_category: '免税',
    });
    expect(created.status).toBe(201);
    const item = (await created.json()) as { id: number; tax_rate: number; tax_category: string };
    expect(item.tax_rate).toBe(0);
    expect(item.tax_category).toBe('免税');

    const taxable = await send('PUT', `/api/items/${item.id}`, owner, { tax_rate: 10, tax_category: '免税' });
    expect(taxable.status).toBe(200);
    expect(((await taxable.json()) as { tax_category: string }).tax_category).toBe('');

    const exempt = await send('PUT', `/api/items/${item.id}`, owner, { tax_rate: 0, tax_category: '不課税' });
    expect(((await exempt.json()) as { tax_category: string }).tax_category).toBe('不課税');
  });

  it('不正な税区分は空になる', async () => {
    const owner = addUser('items-owner-2@example.com', 'admin');
    const created = await send('POST', '/api/items', owner, {
      name: '送料',
      tax_rate: 0,
      tax_category: 'でたらめ',
    });
    expect(((await created.json()) as { tax_category: string }).tax_category).toBe('');
  });
});

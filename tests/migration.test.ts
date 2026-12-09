import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MIGRATIONS = path.resolve(process.cwd(), 'migrations');

function migrationFiles(): string[] {
  return fs
    .readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

function apply(db: DatabaseSync, name: string): void {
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

let dir = '';
let db: DatabaseSync;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-mig-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function seedBefore0008(): void {
  const files = migrationFiles();
  const index = files.indexOf('0008_invoice_number_per_user.sql');
  expect(index).toBeGreaterThan(0);

  // 0007 は既存データを「最も古いユーザー」に割り当てるので、その前にユーザーを入れる。
  for (const name of files.slice(0, index)) {
    if (name === '0007_per_user_data.sql') {
      db.prepare('INSERT INTO users (email, salt, password_hash, created_at) VALUES (?, ?, ?, ?)').run(
        'first@example.com',
        'salt',
        'hash',
        '2026-01-01T00:00:00.000Z',
      );
      db.prepare('INSERT INTO users (email, salt, password_hash, created_at) VALUES (?, ?, ?, ?)').run(
        'second@example.com',
        'salt',
        'hash',
        '2026-01-02T00:00:00.000Z',
      );
    }
    apply(db, name);
  }

  db.prepare(
    `INSERT INTO invoices (owner_id, number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(1, 'INV-0001', '2026-01-01', '2026-02-01', 'draft', '{"name":"株式会社A"}', '備考', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

  const line = db.prepare(
    `INSERT INTO invoice_lines (invoice_id, position, item_id, name, quantity_milli, unit, unit_price, tax_rate)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  line.run(1, 1, null, '設計', 1000, '式', 50000, 10);
  line.run(1, 2, null, '実装', 2500, '時間', 8000, 10);
  line.run(1, 3, null, '保守', 1000, '月', 12000, 8);

  db.prepare('INSERT INTO audit_log (invoice_id, action, before_json, after_json, at, owner_id) VALUES (?, ?, ?, ?, ?, ?)').run(
    1,
    'create',
    null,
    '{"number":"INV-0001"}',
    '2026-01-01T00:00:00.000Z',
    1,
  );
}

describe('0008_invoice_number_per_user', () => {
  it('請求書を作り直しても明細と監査ログを残す', () => {
    seedBefore0008();
    apply(db, '0008_invoice_number_per_user.sql');

    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoice_lines').get()).toEqual({ n: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get()).toEqual({ n: 1 });

    const rows = db
      .prepare('SELECT id, invoice_id, position, name, quantity_milli, unit, unit_price, tax_rate FROM invoice_lines ORDER BY position')
      .all();
    expect(rows).toEqual([
      { id: 1, invoice_id: 1, position: 1, name: '設計', quantity_milli: 1000, unit: '式', unit_price: 50000, tax_rate: 10 },
      { id: 2, invoice_id: 1, position: 2, name: '実装', quantity_milli: 2500, unit: '時間', unit_price: 8000, tax_rate: 10 },
      { id: 3, invoice_id: 1, position: 3, name: '保守', quantity_milli: 1000, unit: '月', unit_price: 12000, tax_rate: 8 },
    ]);

    const invoice = db.prepare('SELECT id, owner_id, number, customer_json FROM invoices').get();
    expect(invoice).toMatchObject({ id: 1, owner_id: 1, number: 'INV-0001' });
  });

  it('番号は「ユーザーごと」に一意で、別ユーザーなら同じ番号を使える', () => {
    seedBefore0008();
    apply(db, '0008_invoice_number_per_user.sql');

    const insert = db.prepare(
      `INSERT INTO invoices (owner_id, number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const values = (owner: number, number: string) =>
      [owner, number, '2026-03-01', '2026-03-31', 'draft', '{}', '', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'] as const;

    // 同じユーザーの同じ番号は拒否する。
    expect(() => insert.run(...values(1, 'INV-0001'))).toThrow(/UNIQUE/);
    // 別のユーザーなら同じ番号を使える。
    expect(() => insert.run(...values(2, 'INV-0001'))).not.toThrow();
  });

  it('再構築後も請求書の削除で明細が消える（CASCADE が残っている）', () => {
    seedBefore0008();
    apply(db, '0008_invoice_number_per_user.sql');

    db.prepare('DELETE FROM invoices WHERE id = 1').run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoice_lines').get()).toEqual({ n: 0 });
  });
});

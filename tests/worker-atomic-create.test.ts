import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CustomerSnapshot, Invoice, InvoiceInput } from '../shared/types';
import { createInvoice, duplicateInvoice, saveInvoice, verifyAuditChain, verifyAuditChainDetailed } from '../worker/repo';
import { createFirstAdmin } from '../worker/users';

/**
 * 請求書・明細・監査ログの作成を1つの batch（トランザクション）で確定させる（issue #68）。
 *
 * - `createInvoice` は請求書 INSERT と監査 INSERT を同じ batch に入れる。監査 INSERT が
 *   失敗したら請求書も残らない。
 * - `duplicateInvoice` は請求書 INSERT・明細 INSERT・監査 INSERT を同じ batch に入れる。
 *   明細が失敗したらヘッダも残らない。
 * - 請求書 id は INSERT の後でしか分からないので、監査の entity_id は SQL の `MAX(id)` で埋め、
 *   ハッシュ入力は `hash_input` に残す（`verifyAuditChain` がそれを検算する）。
 *
 * D1 は本物を使えないので、`node:sqlite` に最小アダプタを噛ませる。`batch` は D1 と同じく
 * 「BEGIN → 各文 → COMMIT、失敗したら ROLLBACK」で実行する。失敗の注入は batch の途中
 * （＝請求書 INSERT が済んだ後）で行い、原子性そのものを確かめる。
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
let owner: number;
/** batch の途中で失敗させる文（SQL の部分一致）。null なら失敗させない。 */
let failOn: string | null;
/**
 * スタンプ UPDATE の失敗を何回か挟む。UPDATE audit_log ... SET hash の run() のうち、
 * 先頭からこの回数だけ例外にする。再試行で吸収できるか、再試行でも残るかを見る。
 */
let stampFailuresLeft = 0;
let stampAttempts = 0;

function execute(sql: string, values: SQLValue[]) {
  // スタンプの UPDATE だけを数えて、指定回数だけ失敗させる（再試行の確認用）。
  if (/^UPDATE audit_log SET hash/.test(sql.trim())) {
    stampAttempts += 1;
    if (stampFailuresLeft > 0) {
      stampFailuresLeft -= 1;
      throw new Error('D1_ERROR: injected stamp failure');
    }
  }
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

let database: D1Database;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-atomic-create-'));
  db = new DatabaseSync(path.join(dir, 'invoice.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
  }
  failOn = null;
  stampFailuresLeft = 0;
  stampAttempts = 0;
  database = d1();
  owner = (await createFirstAdmin(database, PASSWORD_PEPPER, EMAIL, PASSWORD))!;
});

afterEach(() => {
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

const LINES: InvoiceInput['lines'] = [
  { item_id: null, name: '作業', quantity_milli: 1000, unit: '式', unit_price: 10000, tax_rate: 10 },
  { item_id: null, name: '追加作業', quantity_milli: 2000, unit: '時間', unit_price: 8000, tax_rate: 10 },
];

function count(table: 'invoices' | 'invoice_lines' | 'audit_log' | 'audit_lease'): number {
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

function invoiceInput(invoice: Invoice, lines: InvoiceInput['lines']): InvoiceInput {
  return {
    number: invoice.number,
    issue_date: invoice.issue_date,
    due_date: invoice.due_date,
    status: invoice.status,
    customer: CUSTOMER,
    note: '備考',
    lines,
  };
}

/** 宛名と明細が入った下書き（複製元）を作る。 */
async function draftWithLines(): Promise<Invoice> {
  const draft = await createInvoice(database, owner, '2026-12-08');
  return saveInvoice(database, owner, draft.id, invoiceInput(draft, LINES), null, draft.revision ?? 1);
}

describe('createInvoice の原子性', () => {
  it('請求書と監査ログを1つの batch で作り、鎖を検算できる', async () => {
    const invoice = await createInvoice(database, owner, '2026-12-08');

    expect(invoice.number).toBe('202612-001');
    expect(count('invoices')).toBe(1);
    const [created] = auditRows();
    expect(created).toMatchObject({
      entity: 'invoice',
      entity_id: invoice.id,
      invoice_id: invoice.id,
      action: 'create',
    });
    // 請求書 id は INSERT の後でしか分からないので、id 抜きのハッシュ入力を残す。
    expect(created!.hash_input).not.toBeNull();
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('監査 INSERT が失敗したら請求書も監査も残さない', async () => {
    failOn = 'INSERT INTO audit_log';

    await expect(createInvoice(database, owner, '2026-12-08')).rejects.toThrow(/injected failure/);

    expect(count('invoices')).toBe(0);
    expect(count('invoice_lines')).toBe(0);
    expect(count('audit_log')).toBe(0);
    // 失敗してもリースは解放する（次の操作が詰まらない）。
    expect(count('audit_lease')).toBe(0);
  });

  it('スタンプ: 作成監査行は ID 込み入力で確定し、ID 改ざんを検出できる（VULN-02）', async () => {
    const invoice = await createInvoice(database, owner, '2026-12-08');
    const row = db.prepare("SELECT id, hash_input FROM audit_log WHERE action = 'create'").get() as unknown as { id: number; hash_input: string };
    // 実際の entity_id / invoice_id がハッシュ入力に入っている（旧形式ではない）。
    expect(row.hash_input).toContain(`\u001finvoice\u001f${invoice.id}\u001f${invoice.id}\u001f`);
    // ID を書き換えると壊れた行として出る。
    db.prepare('UPDATE audit_log SET entity_id = 999999 WHERE id = ?').run(row.id);
    expect(await verifyAuditChain(database, owner)).toBe(row.id);
  });

  it('スタンプが一回失敗しても再試行で直り、鎖は通る', async () => {
    stampFailuresLeft = 1;
    const invoice = await createInvoice(database, owner, '2026-12-08');

    // 失敗1回 + 成功1回で、再試行が効いたことが分かる。
    expect(stampAttempts).toBeGreaterThanOrEqual(2);
    const row = db.prepare("SELECT id, hash_input FROM audit_log WHERE action = 'create'").get() as unknown as { id: number; hash_input: string };
    expect(row.hash_input).toContain(`\u001finvoice\u001f${invoice.id}\u001f${invoice.id}\u001f`);
    const verified = await verifyAuditChainDetailed(database, owner);
    expect(verified.brokenId).toBeNull();
    expect(verified.unstampedIds).toEqual([]);
    expect(verified.legacyIds).toEqual([]);
  });

  it('スタンプが再試行でも失敗したら、操作は成功扱いで行番号つきで分かる', async () => {
    stampFailuresLeft = 99;
    const invoice = await createInvoice(database, owner, '2026-12-08');

    // 請求書は作られている。再試行は短い回数で止まる。
    expect(invoice.id).toBeGreaterThan(0);
    expect(stampAttempts).toBe(3);
    const row = db.prepare("SELECT id FROM audit_log WHERE action = 'create'").get() as unknown as { id: number };
    const verified = await verifyAuditChainDetailed(database, owner);
    expect(verified.brokenId).toBeNull();
    expect(verified.unstampedIds).toEqual([row.id]);
    expect(verified.legacyIds).toEqual([row.id]);
  });

  it('監査 INSERT が失敗しても、先に作った請求書の鎖は壊さない', async () => {
    const first = await createInvoice(database, owner, '2026-12-08');
    failOn = 'INSERT INTO audit_log';

    await expect(createInvoice(database, owner, '2026-12-08')).rejects.toThrow(/injected failure/);

    failOn = null;
    expect(count('invoices')).toBe(1);
    const second = await createInvoice(database, owner, '2026-12-08');
    expect(second.number).toBe('202612-002');
    expect(await verifyAuditChain(database, owner)).toBeNull();
    expect(auditRows().map((row) => `${row.action}:${row.entity_id}`)).toEqual([
      `create:${first.id}`,
      `create:${second.id}`,
    ]);
  });
});

describe('duplicateInvoice の原子性', () => {
  it('請求書・明細・監査ログを1つの batch で作り、鎖を検算できる', async () => {
    const source = await draftWithLines();

    const copy = (await duplicateInvoice(database, owner, source.id))!;

    expect(copy.id).not.toBe(source.id);
    expect(copy.status).toBe('draft');
    expect(copy.customer).toEqual(CUSTOMER);
    expect(copy.lines.map((line) => line.name)).toEqual(['作業', '追加作業']);
    expect(count('invoices')).toBe(2);
    expect(count('invoice_lines')).toBe(4);

    const duplicated = auditRows().filter((row) => row.action === 'duplicate');
    expect(duplicated).toHaveLength(1);
    expect(duplicated[0]).toMatchObject({ entity_id: copy.id, invoice_id: copy.id });
    expect(duplicated[0]!.hash_input).not.toBeNull();
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });

  it('明細 INSERT が失敗したらヘッダも監査も残さない', async () => {
    const source = await draftWithLines();
    const invoicesBefore = count('invoices');
    const linesBefore = count('invoice_lines');
    const auditBefore = count('audit_log');
    failOn = 'INSERT INTO invoice_lines';

    await expect(duplicateInvoice(database, owner, source.id)).rejects.toThrow(/injected failure/);

    expect(count('invoices')).toBe(invoicesBefore);
    expect(count('invoice_lines')).toBe(linesBefore);
    expect(count('audit_log')).toBe(auditBefore);
    expect(await verifyAuditChain(database, owner)).toBeNull();
  });
});

describe('hash_input の後方互換', () => {
  it('請求書 id を後から埋めない行は hash_input を保存せず、列から検算する', async () => {
    await draftWithLines();

    // 保存（update）の行は entity_id を知った上で書くので、従来どおり列から再計算できる。
    const update = auditRows().find((row) => row.action === 'update');
    expect(update).toBeDefined();
    expect(update!.hash_input).toBeNull();
    expect(await verifyAuditChain(database, owner)).toBeNull();

    // 列を書き換えたら検出できる（hash_input に逃げていない）。
    const row = db.prepare("SELECT id FROM audit_log WHERE action = 'update'").get() as unknown as { id: number };
    db.prepare("UPDATE audit_log SET action = 'tampered' WHERE id = ?").run(row.id);
    expect(await verifyAuditChain(database, owner)).toBe(row.id);
  });
});

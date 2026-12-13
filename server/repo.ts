import type { DatabaseSync } from 'node:sqlite';
import { computeTotals, lineAmount, monthEnd, nextInvoiceNumber, todayISO } from '../shared/calc';
import type {
  Customer,
  CustomerSnapshot,
  Invoice,
  InvoiceInput,
  InvoiceLine,
  InvoiceSummary,
  Item,
  Settings,
} from '../shared/types';

interface InvoiceRow {
  id: number;
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer_json: string;
  note: string;
  created_at: string;
  updated_at: string;
  issued_at: string | null;
  issued_by: string | null;
  issued_hash: string | null;
  issued_pdf_key: string | null;
}

interface LineRow {
  id: number;
  invoice_id: number;
  item_id: number | null;
  name: string;
  quantity_milli: number;
  unit: string;
  unit_price: number;
  tax_rate: number;
  tax_category: string | null;
}

export const EMPTY_CUSTOMER: CustomerSnapshot = {
  name: '',
  department: '',
  honorific: '御中',
  postal_code: '',
  address: '',
  email: '',
};

export function getSettings(db: DatabaseSync): Settings {
  // SAFETY: settings は id = 1 の1行だけで、`SELECT *` の列は Settings と一致する。
  const row = db.prepare('SELECT * FROM settings WHERE id = 1').get() as unknown as Settings;
  return {
    company_name: row.company_name,
    address: row.address,
    tel: row.tel,
    email: row.email,
    registration_no: row.registration_no,
    bank_info: row.bank_info,
    default_note: row.default_note,
    show_net_amount: row.show_net_amount ?? 0,
    logo_file: row.logo_file ?? null,
    hanko_file: row.hanko_file ?? null,
  };
}

const SETTINGS_COLUMNS = [
  'company_name',
  'address',
  'tel',
  'email',
  'registration_no',
  'bank_info',
  'default_note',
  'show_net_amount',
  'logo_file',
  'hanko_file',
] as const;

export function updateSettings(db: DatabaseSync, patch: Partial<Settings>): Settings {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const column of SETTINGS_COLUMNS) {
    if (patch[column] !== undefined) {
      sets.push(`${column} = ?`);
      values.push(patch[column] ?? null);
    }
  }
  if (sets.length) {
    db.prepare(`UPDATE settings SET ${sets.join(', ')} WHERE id = 1`).run(...values);
  }
  return getSettings(db);
}

export function listCustomers(db: DatabaseSync, includeArchived: boolean): Customer[] {
  const sql = includeArchived
    ? 'SELECT * FROM customers ORDER BY name'
    : 'SELECT * FROM customers WHERE is_archived = 0 ORDER BY name';
  // SAFETY: customers の `SELECT *` の列は Customer と一致する。
  return db.prepare(sql).all() as unknown as Customer[];
}

export function createCustomer(db: DatabaseSync, input: CustomerSnapshot): Customer {
  const result = db
    .prepare(
      `INSERT INTO customers (name, department, honorific, postal_code, address, email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.name,
      input.department,
      input.honorific,
      input.postal_code,
      input.address,
      input.email,
      new Date().toISOString(),
    );
  // SAFETY: 直前に挿入した行を id で読み直しており、`SELECT *` の列は Customer と一致する。
  return db
    .prepare('SELECT * FROM customers WHERE id = ?')
    .get(Number(result.lastInsertRowid)) as unknown as Customer;
}

export function updateCustomer(db: DatabaseSync, id: number, patch: Partial<Customer>): Customer | null {
  const sets: string[] = [];
  const values: (string | number)[] = [];
  for (const column of ['name', 'department', 'honorific', 'postal_code', 'address', 'email', 'is_archived'] as const) {
    if (patch[column] !== undefined) {
      sets.push(`${column} = ?`);
      values.push(patch[column] as string | number);
    }
  }
  if (sets.length) {
    db.prepare(`UPDATE customers SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }
  const row = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
  // SAFETY: customers の `SELECT *` の列は Customer と一致する（行が無ければ null）。
  return (row as unknown as Customer) ?? null;
}

export function listItems(db: DatabaseSync, includeArchived: boolean): Item[] {
  const sql = includeArchived
    ? 'SELECT * FROM items ORDER BY is_archived, name'
    : 'SELECT * FROM items WHERE is_archived = 0 ORDER BY name';
  // SAFETY: items の `SELECT *` の列は Item と一致する。
  return db.prepare(sql).all() as unknown as Item[];
}

export function createItem(db: DatabaseSync, input: Omit<Item, 'id' | 'is_archived' | 'created_at'>): Item {
  const result = db
    .prepare('INSERT INTO items (name, unit, unit_price, tax_rate, tax_category, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(input.name, input.unit, input.unit_price, input.tax_rate, input.tax_category, new Date().toISOString());
  // SAFETY: 直前に挿入した行を id で読み直しており、`SELECT *` の列は Item と一致する。
  return db.prepare('SELECT * FROM items WHERE id = ?').get(Number(result.lastInsertRowid)) as unknown as Item;
}

export function updateItem(db: DatabaseSync, id: number, patch: Partial<Item>): Item | null {
  const sets: string[] = [];
  const values: (string | number)[] = [];
  for (const column of ['name', 'unit', 'unit_price', 'tax_rate', 'tax_category', 'is_archived'] as const) {
    if (patch[column] !== undefined) {
      sets.push(`${column} = ?`);
      values.push(patch[column] as string | number);
    }
  }
  if (sets.length) {
    db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  // SAFETY: items の `SELECT *` の列は Item と一致する（行が無ければ null）。
  return (row as unknown as Item) ?? null;
}

function toLine(row: LineRow): InvoiceLine {
  return {
    id: row.id,
    item_id: row.item_id,
    name: row.name,
    quantity_milli: row.quantity_milli,
    unit: row.unit,
    unit_price: row.unit_price,
    tax_rate: row.tax_rate,
    tax_category: row.tax_category ?? '',
  };
}

function toInvoice(row: InvoiceRow, lines: InvoiceLine[]): Invoice {
  return {
    id: row.id,
    number: row.number,
    issue_date: row.issue_date,
    due_date: row.due_date,
    status: row.status,
    customer: JSON.parse(row.customer_json) as CustomerSnapshot,
    note: row.note,
    lines,
    created_at: row.created_at,
    updated_at: row.updated_at,
    issued_at: row.issued_at ?? null,
    issued_by: row.issued_by ?? null,
    issued_hash: row.issued_hash ?? null,
    issued_pdf_key: row.issued_pdf_key ?? null,
    totals: computeTotals(lines),
  };
}

export function getInvoice(db: DatabaseSync, id: number): Invoice | null {
  // SAFETY: invoices の `SELECT *` の列は InvoiceRow と一致する（行が無ければ undefined）。
  const row = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as unknown as InvoiceRow | undefined;
  if (!row) return null;
  // SAFETY: invoice_lines の `SELECT *` の列は LineRow と一致する。
  const lines = db
    .prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id')
    .all(id) as unknown as LineRow[];
  return toInvoice(row, lines.map(toLine));
}

function existingNumbers(db: DatabaseSync): string[] {
  // SAFETY: `SELECT number` の戻り値は number 列だけを持つ。
  const rows = db.prepare('SELECT number FROM invoices').all() as unknown as { number: string }[];
  return rows.map((row) => row.number);
}

/** 下書きを1件作る。番号は作成時に採番し、支払期限は翌月末を初期値にする。 */
export function createInvoice(db: DatabaseSync, issueDate = todayISO()): Invoice {
  const number = nextInvoiceNumber(existingNumbers(db), issueDate);
  // SAFETY: `SELECT default_note` の戻り値は default_note 列だけを持つ（行が無ければ undefined）。
  const settings = db.prepare('SELECT default_note FROM settings WHERE id = 1').get() as unknown as { default_note: string } | undefined;
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO invoices (number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
    )
    .run(number, issueDate, monthEnd(issueDate, 1), JSON.stringify(EMPTY_CUSTOMER), settings?.default_note ?? '', now, now);
  return getInvoice(db, Number(result.lastInsertRowid))!;
}

/** 発行済みの請求書を内容変更して保存しようとしたときのエラー（ローカル版）。 */
export class InvoiceLockedError extends Error {
  constructor() {
    super('発行済みの請求書は変更できません。訂正する場合は複製してください。');
    this.name = 'InvoiceLockedError';
  }
}

/** 発行済みの no-op 判定に使う内容（status は含めない）。 */
function invoiceContent(value: Invoice | InvoiceInput): string {
  return JSON.stringify([
    value.number,
    value.issue_date,
    value.due_date,
    [
      value.customer.name,
      value.customer.department,
      value.customer.honorific,
      value.customer.postal_code,
      value.customer.address,
      value.customer.email,
    ],
    value.note,
    value.lines.map((line) => [
      line.item_id ?? null,
      line.name,
      line.quantity_milli,
      line.unit,
      line.unit_price,
      line.tax_rate,
      line.tax_category ?? '',
    ]),
  ]);
}

export function saveInvoice(db: DatabaseSync, id: number, input: InvoiceInput): Invoice {
  const before = getInvoice(db, id);
  // 発行済みは内容を変えられない（同一内容の保存は PDF 後の自動保存として通す）。
  // status はクライアントの値を保存しない（発行は PDF エンドポイントだけが行う）。
  if (before?.status === 'issued') {
    if (invoiceContent(before) !== invoiceContent(input)) throw new InvoiceLockedError();
    return before;
  }
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE invoices SET number = ?, issue_date = ?, due_date = ?, customer_json = ?, note = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      input.number,
      input.issue_date,
      input.due_date,
      JSON.stringify(input.customer),
      input.note,
      now,
      id,
    );

    db.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?').run(id);
    const insert = db.prepare(
      `INSERT INTO invoice_lines (invoice_id, position, item_id, name, quantity_milli, unit, unit_price, tax_rate, tax_category)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    input.lines.forEach((line, index) => {
      insert.run(
        id,
        index,
        line.item_id,
        line.name,
        line.quantity_milli,
        line.unit,
        line.unit_price,
        line.tax_rate,
        line.tax_category ?? '',
      );
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getInvoice(db, id)!;
}

export function duplicateInvoice(db: DatabaseSync, id: number): Invoice | null {
  const source = getInvoice(db, id);
  if (!source) return null;
  const issueDate = todayISO();
  const number = nextInvoiceNumber(existingNumbers(db), issueDate);
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    const result = db
      .prepare(
        `INSERT INTO invoices (number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
      )
      .run(
        number,
        issueDate,
        monthEnd(issueDate, 1),
        JSON.stringify(source.customer),
        source.note,
        now,
        now,
      );
    const newId = Number(result.lastInsertRowid);
    const insert = db.prepare(
      `INSERT INTO invoice_lines (invoice_id, position, item_id, name, quantity_milli, unit, unit_price, tax_rate, tax_category)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    source.lines.forEach((line, index) => {
      insert.run(
        newId,
        index,
        line.item_id,
        line.name,
        line.quantity_milli,
        line.unit,
        line.unit_price,
        line.tax_rate,
        line.tax_category ?? '',
      );
    });
    db.exec('COMMIT');
    return getInvoice(db, newId);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function deleteInvoice(db: DatabaseSync, id: number): boolean {
  // SAFETY: `SELECT status` の戻り値は status 列だけを持つ（行が無ければ undefined）。
  const row = db.prepare('SELECT status FROM invoices WHERE id = ?').get(id) as unknown as
    | { status: string }
    | undefined;
  if (!row) return false;
  // 発行済みは証憑なので消さない（訂正は複製。issue #119）。
  if (row.status === 'issued') throw new InvoiceLockedError();
  const result = db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
  return result.changes > 0;
}

export function setInvoiceStatus(db: DatabaseSync, id: number, status: string): void {
  db.prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
}

export interface IssuedSnapshot {
  hash: string;
  key: string;
  actor?: string | null;
}

/** 発行済みにし、発行時点の PDF ハッシュ・保存キー・日時を残す（issue #95）。 */
export function markIssuedLocal(db: DatabaseSync, id: number, snapshot: IssuedSnapshot): void {
  const at = new Date().toISOString();
  db.prepare(
    `UPDATE invoices SET status = 'issued', issued_at = ?, issued_by = ?, issued_hash = ?, issued_pdf_key = ?, updated_at = ?
     WHERE id = ?`,
  ).run(at, snapshot.actor ?? null, snapshot.hash, snapshot.key, at, id);
}

/** 一覧の1ページ分（issue #112）。worker の `listInvoices` と同じ形。 */
export interface InvoicePage {
  rows: InvoiceSummary[];
  total: number;
  limit: number;
  offset: number;
}

/** 一覧の既定件数と上限（issue #112）。 */
export const INVOICE_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

export function listInvoices(
  db: DatabaseSync,
  query: string,
  status: string,
  options: { limit?: number; offset?: number } = {},
): InvoicePage {
  const where: string[] = [];
  const params: string[] = [];
  if (query) {
    // % と _ は LIKE のワイルドカード。記号を含む検索語が全件一致にならないようエスケープする。
    const pattern = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    where.push("(number LIKE ? ESCAPE '\\' OR customer_json LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? INVOICE_PAGE_SIZE), 1), MAX_PAGE_SIZE);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);

  // WHERE 句は固定のフラグメント（'status = ?' と LIKE 句）だけを連結し、値は params で bind する。
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countSql = `SELECT COUNT(*) AS n FROM invoices ${whereSql}`;
  // SAFETY: `SELECT COUNT(*)` の戻り値は n 列だけを持つ（行が無ければ undefined）。
  const totalRow = db.prepare(countSql).get(...params) as unknown as { n: number } | undefined;
  const total = totalRow?.n ?? 0;

  const sql = `SELECT * FROM invoices ${whereSql} ORDER BY issue_date DESC, id DESC LIMIT ? OFFSET ?`;
  // SAFETY: invoices の `SELECT *` の列は InvoiceRow と一致する。
  const rows = db.prepare(sql).all(...params, limit, offset) as unknown as InvoiceRow[];
  if (rows.length === 0) return { rows: [], total, limit, offset };

  const placeholders = rows.map(() => '?').join(',');
  // SAFETY: invoice_lines の `SELECT *` の列は LineRow と一致する。
  const lineRows = db
    .prepare(`SELECT * FROM invoice_lines WHERE invoice_id IN (${placeholders}) ORDER BY invoice_id, position`)
    .all(...rows.map((row) => row.id)) as unknown as LineRow[];

  const linesByInvoice = new Map<number, InvoiceLine[]>();
  for (const row of lineRows) {
    const list = linesByInvoice.get(row.invoice_id) ?? [];
    list.push(toLine(row));
    linesByInvoice.set(row.invoice_id, list);
  }

  const summaries = rows.map((row) => {
    const lines = linesByInvoice.get(row.id) ?? [];
    const totals = computeTotals(lines);
    let customerName = '';
    try {
      customerName = (JSON.parse(row.customer_json) as CustomerSnapshot).name;
    } catch {
      customerName = '';
    }
    return {
      id: row.id,
      number: row.number,
      issue_date: row.issue_date,
      due_date: row.due_date,
      status: row.status,
      customer_name: customerName,
      total: totals.total,
    };
  });
  return { rows: summaries, total, limit, offset };
}

export interface ExportRow {
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer_name: string;
  item_name: string;
  quantity_milli: number;
  unit: string;
  unit_price: number;
  amount: number;
  tax_rate: number;
  tax_category: string;
}

/**
 * Excel 出力用に、明細1行＝1レコードで返す（`worker/repo.ts` の `exportRows` と同じ列）。
 * フィルタ（検索語・状態）は一覧画面と同じ条件を使う。
 */
export function exportRows(db: DatabaseSync, query: string, status: string): ExportRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (query) {
    // % と _ は LIKE のワイルドカード。記号を含む検索語が全件一致にならないようエスケープする。
    const pattern = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    where.push("(i.number LIKE ? ESCAPE '\\' OR i.customer_json LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (status) {
    where.push('i.status = ?');
    params.push(status);
  }

  const sql = `SELECT i.number, i.issue_date, i.due_date, i.status, i.customer_json,
                      l.name AS line_name, l.quantity_milli, l.unit, l.unit_price, l.tax_rate, l.tax_category
               FROM invoices i
               LEFT JOIN invoice_lines l ON l.invoice_id = i.id
               ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY i.issue_date DESC, i.id DESC, l.position, l.id`;

  // SAFETY: node:sqlite の all() は列名→値のオブジェクトを返す。SELECT の列と下の型は一致する。
  const rows = db.prepare(sql).all(...params) as unknown as {
    number: string;
    issue_date: string;
    due_date: string;
    status: string;
    customer_json: string;
    line_name: string | null;
    quantity_milli: number | null;
    unit: string | null;
    unit_price: number | null;
    tax_rate: number | null;
    tax_category: string | null;
  }[];

  return rows.map((row) => {
    let customerName = '';
    try {
      customerName = (JSON.parse(row.customer_json) as CustomerSnapshot).name;
    } catch {
      customerName = '';
    }
    const quantityMilli = row.quantity_milli ?? 0;
    const unitPrice = row.unit_price ?? 0;
    return {
      number: row.number,
      issue_date: row.issue_date,
      due_date: row.due_date,
      status: row.status,
      customer_name: customerName,
      item_name: row.line_name ?? '',
      quantity_milli: quantityMilli,
      unit: row.unit ?? '',
      unit_price: unitPrice,
      amount: lineAmount(quantityMilli, unitPrice),
      tax_rate: row.tax_rate ?? 0,
      tax_category: row.tax_category ?? '',
    };
  });
}

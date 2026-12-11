import type { DatabaseSync } from 'node:sqlite';
import { computeTotals, lineAmount, monthEnd, nextInvoiceNumber, todayISO } from '../shared/calc';
import { invoiceContent } from '../shared/invoice-content';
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
  const row = db.prepare('SELECT * FROM settings WHERE id = 1').get() as unknown as Settings;
  return {
    company_name: row.company_name,
    address: row.address,
    tel: row.tel,
    email: row.email,
    registration_no: row.registration_no,
    bank_info: row.bank_info,
    default_note: row.default_note,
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
  'logo_file',
  'hanko_file',
] as const;

export function updateSettings(db: DatabaseSync, patch: Partial<Settings>): Settings {
  const sets: string[] = [];
  const values: (string | null)[] = [];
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
  return (row as unknown as Customer) ?? null;
}

export function listItems(db: DatabaseSync, includeArchived: boolean): Item[] {
  const sql = includeArchived
    ? 'SELECT * FROM items ORDER BY is_archived, name'
    : 'SELECT * FROM items WHERE is_archived = 0 ORDER BY name';
  return db.prepare(sql).all() as unknown as Item[];
}

export function createItem(db: DatabaseSync, input: Omit<Item, 'id' | 'is_archived' | 'created_at'>): Item {
  const result = db
    .prepare('INSERT INTO items (name, unit, unit_price, tax_rate, tax_category, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(input.name, input.unit, input.unit_price, input.tax_rate, input.tax_category, new Date().toISOString());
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
    totals: computeTotals(lines),
  };
}

export function getInvoice(db: DatabaseSync, id: number): Invoice | null {
  const row = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as unknown as InvoiceRow | undefined;
  if (!row) return null;
  const lines = db
    .prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id')
    .all(id) as unknown as LineRow[];
  return toInvoice(row, lines.map(toLine));
}

function existingNumbers(db: DatabaseSync): string[] {
  const rows = db.prepare('SELECT number FROM invoices').all() as unknown as { number: string }[];
  return rows.map((row) => row.number);
}

/** 下書きを1件作る。番号は作成時に採番し、支払期限は翌月末を初期値にする。 */
export function createInvoice(db: DatabaseSync, issueDate = todayISO()): Invoice {
  const number = nextInvoiceNumber(existingNumbers(db), issueDate);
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

/**
 * 発行済みの請求書を内容変更して保存しようとしたときのエラー。
 * HTTP への変換（409）は呼び出し側（`server/app.ts`）で行う。
 */
export class InvoiceLockedError extends Error {
  constructor() {
    super('発行済みの請求書は変更できません。訂正する場合は複製してください。');
    this.name = 'InvoiceLockedError';
  }
}

/**
 * 請求書を保存する。
 *
 * 発行済みは内容を変えられない（同一内容の保存だけ no-op として通す）。
 * status は保存しない（下書き→発行済みは PDF 発行だけが行う）。
 * 以前は input.status をそのまま書いていたので、API を直接叩けば
 * 発行済みを下書きに戻せた。
 */
export function saveInvoice(db: DatabaseSync, id: number, input: InvoiceInput): Invoice {
  const existing = getInvoice(db, id);
  if (!existing) throw new Error('請求書が見つかりません');
  if (existing.status === 'issued') {
    if (invoiceContent(existing) !== invoiceContent(input)) throw new InvoiceLockedError();
    return existing;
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
  const result = db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
  return result.changes > 0;
}

/** 一覧の総件数（ページ送りの表示に使う）。絞り込み条件は `listInvoices` と同じ。 */
export function countInvoices(db: DatabaseSync, query: string, status: string): number {
  const where: string[] = [];
  const params: string[] = [];
  if (query) {
    const pattern = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    where.push("(number LIKE ? ESCAPE '\\' OR customer_json LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM invoices ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
    .get(...params) as unknown as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * PDF を発行済みとして保存する。以降の再出力はこの PDF をそのまま返す。
 * 発行済みを上書きしない（普通は status が draft のときだけ効く）。
 */
export function markIssuedLocal(db: DatabaseSync, id: number, pdf: Uint8Array): void {
  db.prepare(
    `UPDATE invoices SET status = 'issued', issued_pdf = ?, updated_at = ?
     WHERE id = ? AND status = 'draft'`,
  ).run(pdf, new Date().toISOString(), id);
}

/** 発行時に保存した PDF。まだ発行していなければ null。 */
export function getIssuedPdf(db: DatabaseSync, id: number): Uint8Array | null {
  const row = db.prepare('SELECT issued_pdf FROM invoices WHERE id = ?').get(id) as unknown as
    | { issued_pdf: Uint8Array | null }
    | undefined;
  return row?.issued_pdf ?? null;
}

export function listInvoices(
  db: DatabaseSync,
  query: string,
  status: string,
  options: { limit?: number; offset?: number } = {},
): InvoiceSummary[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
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
  const limit = Math.min(100, Math.max(0, options.limit ?? 0));
  const offset = Math.max(0, options.offset ?? 0);
  const sql = `SELECT * FROM invoices ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY issue_date DESC, id DESC${limit ? ' LIMIT ? OFFSET ?' : ''}`;
  const rows = db
    .prepare(sql)
    .all(...params, ...(limit ? [limit, offset] : [])) as unknown as InvoiceRow[];
  if (rows.length === 0) return [];

  const placeholders = rows.map(() => '?').join(',');
  const lineRows = db
    .prepare(`SELECT * FROM invoice_lines WHERE invoice_id IN (${placeholders}) ORDER BY invoice_id, position`)
    .all(...rows.map((row) => row.id)) as unknown as LineRow[];

  const linesByInvoice = new Map<number, InvoiceLine[]>();
  for (const row of lineRows) {
    const list = linesByInvoice.get(row.invoice_id) ?? [];
    list.push(toLine(row));
    linesByInvoice.set(row.invoice_id, list);
  }

  return rows.map((row) => {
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

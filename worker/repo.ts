import type { D1Database } from '@cloudflare/workers-types';
import { computeTotals, monthEnd, nextInvoiceNumber, todayISO } from '../shared/calc';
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
}

export const EMPTY_CUSTOMER: CustomerSnapshot = {
  name: '',
  department: '',
  honorific: '御中',
  postal_code: '',
  address: '',
  email: '',
};

function rows<T>(result: { results?: unknown }): T[] {
  return (result.results ?? []) as T[];
}

export async function getSettings(db: D1Database): Promise<Settings> {
  const row = await db.prepare('SELECT * FROM settings WHERE id = 1').first<Settings>();
  const found = row ?? ({
    company_name: '',
    address: '',
    tel: '',
    email: '',
    registration_no: '',
    bank_info: '',
    default_note: '',
    logo_file: null,
    hanko_file: null,
  } as Settings);
  return {
    company_name: found.company_name,
    address: found.address,
    tel: found.tel,
    email: found.email,
    registration_no: found.registration_no,
    bank_info: found.bank_info,
    default_note: found.default_note,
    logo_file: found.logo_file ?? null,
    hanko_file: found.hanko_file ?? null,
  };
}

export async function updateSettings(db: D1Database, patch: Partial<Settings>): Promise<Settings> {
  // 動的に SET 句を組み立てないため、未指定は COALESCE で現在値を保つ。
  await db
    .prepare(
      `UPDATE settings SET
         company_name = COALESCE(?, company_name),
         address = COALESCE(?, address),
         tel = COALESCE(?, tel),
         email = COALESCE(?, email),
         registration_no = COALESCE(?, registration_no),
         bank_info = COALESCE(?, bank_info),
         default_note = COALESCE(?, default_note)
       WHERE id = 1`,
    )
    .bind(
      patch.company_name ?? null,
      patch.address ?? null,
      patch.tel ?? null,
      patch.email ?? null,
      patch.registration_no ?? null,
      patch.bank_info ?? null,
      patch.default_note ?? null,
    )
    .run();

  // 画像は NULL（削除）を書きたいので COALESCE を使わず、指定時だけ直接更新する。
  if (patch.logo_file !== undefined) {
    await db.prepare('UPDATE settings SET logo_file = ? WHERE id = 1').bind(patch.logo_file).run();
  }
  if (patch.hanko_file !== undefined) {
    await db.prepare('UPDATE settings SET hanko_file = ? WHERE id = 1').bind(patch.hanko_file).run();
  }

  return getSettings(db);
}

export async function listCustomers(db: D1Database, includeArchived: boolean): Promise<Customer[]> {
  const sql = includeArchived
    ? 'SELECT * FROM customers ORDER BY name'
    : 'SELECT * FROM customers WHERE is_archived = 0 ORDER BY name';
  return rows<Customer>(await db.prepare(sql).all());
}

export async function createCustomer(db: D1Database, input: CustomerSnapshot): Promise<Customer> {
  const result = await db
    .prepare(
      `INSERT INTO customers (name, department, honorific, postal_code, address, email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.name,
      input.department,
      input.honorific,
      input.postal_code,
      input.address,
      input.email,
      new Date().toISOString(),
    )
    .run();
  return (await db
    .prepare('SELECT * FROM customers WHERE id = ?')
    .bind(result.meta.last_row_id)
    .first<Customer>())!;
}

export async function updateCustomer(
  db: D1Database,
  id: number,
  patch: Partial<Customer>,
): Promise<Customer | null> {
  await db
    .prepare(
      `UPDATE customers SET
         name = COALESCE(?, name),
         department = COALESCE(?, department),
         honorific = COALESCE(?, honorific),
         postal_code = COALESCE(?, postal_code),
         address = COALESCE(?, address),
         email = COALESCE(?, email),
         is_archived = COALESCE(?, is_archived)
       WHERE id = ?`,
    )
    .bind(
      patch.name ?? null,
      patch.department ?? null,
      patch.honorific ?? null,
      patch.postal_code ?? null,
      patch.address ?? null,
      patch.email ?? null,
      patch.is_archived ?? null,
      id,
    )
    .run();
  return (await db.prepare('SELECT * FROM customers WHERE id = ?').bind(id).first<Customer>()) ?? null;
}

export async function listItems(db: D1Database, includeArchived: boolean): Promise<Item[]> {
  const sql = includeArchived
    ? 'SELECT * FROM items ORDER BY is_archived, name'
    : 'SELECT * FROM items WHERE is_archived = 0 ORDER BY name';
  return rows<Item>(await db.prepare(sql).all());
}

export async function createItem(
  db: D1Database,
  input: Omit<Item, 'id' | 'is_archived' | 'created_at'>,
): Promise<Item> {
  const result = await db
    .prepare('INSERT INTO items (name, unit, unit_price, tax_rate, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(input.name, input.unit, input.unit_price, input.tax_rate, new Date().toISOString())
    .run();
  return (await db
    .prepare('SELECT * FROM items WHERE id = ?')
    .bind(result.meta.last_row_id)
    .first<Item>())!;
}

export async function updateItem(db: D1Database, id: number, patch: Partial<Item>): Promise<Item | null> {
  await db
    .prepare(
      `UPDATE items SET
         name = COALESCE(?, name),
         unit = COALESCE(?, unit),
         unit_price = COALESCE(?, unit_price),
         tax_rate = COALESCE(?, tax_rate),
         is_archived = COALESCE(?, is_archived)
       WHERE id = ?`,
    )
    .bind(
      patch.name ?? null,
      patch.unit ?? null,
      patch.unit_price ?? null,
      patch.tax_rate ?? null,
      patch.is_archived ?? null,
      id,
    )
    .run();
  return (await db.prepare('SELECT * FROM items WHERE id = ?').bind(id).first<Item>()) ?? null;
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

export async function getInvoice(db: D1Database, id: number): Promise<Invoice | null> {
  const row = await db.prepare('SELECT * FROM invoices WHERE id = ?').bind(id).first<InvoiceRow>();
  if (!row) return null;
  const lines = rows<LineRow>(
    await db.prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id').bind(id).all(),
  );
  return toInvoice(row, lines.map(toLine));
}

async function existingNumbers(db: D1Database): Promise<string[]> {
  return rows<{ number: string }>(await db.prepare('SELECT number FROM invoices').all()).map((row) => row.number);
}

function insertLines(db: D1Database, invoiceId: number, lines: InvoiceLine[]) {
  const statement = db.prepare(
    `INSERT INTO invoice_lines (invoice_id, position, item_id, name, quantity_milli, unit, unit_price, tax_rate)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return lines.map((line, index) =>
    statement.bind(
      invoiceId,
      index,
      line.item_id,
      line.name,
      line.quantity_milli,
      line.unit,
      line.unit_price,
      line.tax_rate,
    ),
  );
}

/** 監査ログ1行分のINSERT。請求書を削除しても履歴は残す。actor は操作したユーザーのメール。 */
function auditStatement(
  db: D1Database,
  invoiceId: number,
  action: string,
  before: unknown,
  after: unknown,
  actor?: string | null,
) {
  return db
    .prepare('INSERT INTO audit_log (invoice_id, action, before_json, after_json, at, actor) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(
      invoiceId,
      action,
      before === undefined ? null : JSON.stringify(before),
      after === undefined ? null : JSON.stringify(after),
      new Date().toISOString(),
      actor ?? null,
    );
}

/** 下書きを1件作る。番号は作成時に採番し、支払期限は翌月末を初期値にする。 */
export async function createInvoice(db: D1Database, issueDate = todayISO()): Promise<Invoice> {
  const number = nextInvoiceNumber(await existingNumbers(db), issueDate);
  const settings = await db.prepare('SELECT default_note FROM settings WHERE id = 1').first<{
    default_note: string;
  }>();
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `INSERT INTO invoices (number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
    )
    .bind(number, issueDate, monthEnd(issueDate, 1), JSON.stringify(EMPTY_CUSTOMER), settings?.default_note ?? '', now, now)
    .run();
  const id = Number(result.meta.last_row_id);
  return (await getInvoice(db, id))!;
}

/** 請求書を保存する。明細の入れ替えと監査ログを1トランザクション（D1 batch）で行う。 */
export async function saveInvoice(
  db: D1Database,
  id: number,
  input: InvoiceInput,
  actor?: string | null,
): Promise<Invoice> {
  const before = await getInvoice(db, id);
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `UPDATE invoices SET number = ?, issue_date = ?, due_date = ?, status = ?, customer_json = ?, note = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        input.number,
        input.issue_date,
        input.due_date,
        input.status,
        JSON.stringify(input.customer),
        input.note,
        now,
        id,
      ),
    db.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?').bind(id),
    ...insertLines(db, id, input.lines),
    auditStatement(db, id, 'update', before, input, actor),
  ]);
  return (await getInvoice(db, id))!;
}

export async function duplicateInvoice(
  db: D1Database,
  id: number,
  actor?: string | null,
): Promise<Invoice | null> {
  const source = await getInvoice(db, id);
  if (!source) return null;
  const issueDate = todayISO();
  const number = nextInvoiceNumber(await existingNumbers(db), issueDate);
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `INSERT INTO invoices (number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
    )
    .bind(number, issueDate, monthEnd(issueDate, 1), JSON.stringify(source.customer), source.note, now, now)
    .run();
  const newId = Number(result.meta.last_row_id);
  const copy = {
    ...source,
    number,
    issue_date: issueDate,
    due_date: monthEnd(issueDate, 1),
    status: 'draft',
  };
  const statements = insertLines(db, newId, source.lines);
  if (statements.length) await db.batch(statements);
  await auditStatement(db, newId, 'duplicate', { from: id }, copy, actor).run();
  return getInvoice(db, newId);
}

export async function deleteInvoice(db: D1Database, id: number, actor?: string | null): Promise<boolean> {
  const before = await getInvoice(db, id);
  if (!before) return false;
  // 履歴を先に残してから削除する（明細は ON DELETE CASCADE で消える）。
  await db.batch([
    auditStatement(db, id, 'delete', before, undefined, actor),
    db.prepare('DELETE FROM invoices WHERE id = ?').bind(id),
  ]);
  return true;
}

export async function setInvoiceStatus(
  db: D1Database,
  id: number,
  status: string,
  actor?: string | null,
): Promise<void> {
  await db.batch([
    db
      .prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?')
      .bind(status, new Date().toISOString(), id),
    auditStatement(db, id, `status:${status}`, undefined, { status }, actor),
  ]);
}

interface SummaryRow {
  id: number;
  number: string;
  issue_date: string;
  due_date: string;
  status: string;
  customer_json: string;
  line_id: number | null;
  item_id: number | null;
  line_name: string | null;
  quantity_milli: number | null;
  unit: string | null;
  unit_price: number | null;
  tax_rate: number | null;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * 一覧を返す。明細は JOIN で1クエリにまとめる（D1 は1クエリのバインド上限が100件のため、
 * id を IN (...) に並べる方式は使わない）。
 */
export async function listInvoices(db: D1Database, query: string, status: string): Promise<InvoiceSummary[]> {
  const where: string[] = [];
  const params: string[] = [];
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    where.push("(i.number LIKE ? ESCAPE '\\' OR i.customer_json LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (status) {
    where.push('i.status = ?');
    params.push(status);
  }

  const sql = `SELECT i.id, i.number, i.issue_date, i.due_date, i.status, i.customer_json,
                      l.id AS line_id, l.item_id, l.name AS line_name, l.quantity_milli, l.unit,
                      l.unit_price, l.tax_rate
               FROM invoices i
               LEFT JOIN invoice_lines l ON l.invoice_id = i.id
               ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY i.issue_date DESC, i.id DESC, l.position, l.id`;

  const joined = rows<SummaryRow>(await db.prepare(sql).bind(...params).all());

  const order: number[] = [];
  const headers = new Map<number, SummaryRow>();
  const linesByInvoice = new Map<number, InvoiceLine[]>();
  for (const row of joined) {
    if (!headers.has(row.id)) {
      headers.set(row.id, row);
      order.push(row.id);
      linesByInvoice.set(row.id, []);
    }
    if (row.line_id !== null) {
      linesByInvoice.get(row.id)!.push({
        id: row.line_id,
        item_id: row.item_id,
        name: row.line_name ?? '',
        quantity_milli: row.quantity_milli ?? 0,
        unit: row.unit ?? '',
        unit_price: row.unit_price ?? 0,
        tax_rate: row.tax_rate ?? 0,
      });
    }
  }

  return order.map((id) => {
    const row = headers.get(id)!;
    const lines = linesByInvoice.get(id) ?? [];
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
      total: computeTotals(lines).total,
    };
  });
}

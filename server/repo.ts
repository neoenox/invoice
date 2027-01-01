import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { computeTotals, lineAmount, monthEnd, nextInvoiceNumber, todayISO } from '../shared/calc';
import { entriesForOrphans, invoiceIdFromIssuedPdfKey, judgeOrphanPdf } from '../shared/orphan-pdf';
import type { Customer, CustomerSnapshot, Invoice, InvoiceInput, InvoiceLine, InvoiceSummary, Item, OrphanPdfEntry, Settings } from '../shared/types';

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
  revision: number;
  issued_at: string | null;
  issued_by: string | null;
  issued_hash: string | null;
  issued_pdf_key: string | null;
  issued_settings_json: string | null;
}

interface LineRow {
  id: number;
  invoice_id: number;
  item_id: number | null;
  traded_at: string | null;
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
    show_issue_date: row.show_issue_date ?? 1,
    show_due_date: row.show_due_date ?? 1,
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
  'show_issue_date',
  'show_due_date',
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
    traded_at: row.traded_at ?? '',
    name: row.name,
    quantity_milli: row.quantity_milli,
    unit: row.unit,
    unit_price: row.unit_price,
    tax_rate: row.tax_rate,
    tax_category: row.tax_category ?? '',
  };
}

function parseIssuedSettings(raw: string | null | undefined): Settings | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Settings> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      company_name: typeof parsed.company_name === 'string' ? parsed.company_name : '',
      address: typeof parsed.address === 'string' ? parsed.address : '',
      tel: typeof parsed.tel === 'string' ? parsed.tel : '',
      email: typeof parsed.email === 'string' ? parsed.email : '',
      registration_no: typeof parsed.registration_no === 'string' ? parsed.registration_no : '',
      bank_info: typeof parsed.bank_info === 'string' ? parsed.bank_info : '',
      default_note: typeof parsed.default_note === 'string' ? parsed.default_note : '',
      show_net_amount: parsed.show_net_amount === 1 ? 1 : 0,
      // スナップショットに無い旧データは、これまでどおり表示する。
      show_issue_date: parsed.show_issue_date === 0 ? 0 : 1,
      show_due_date: parsed.show_due_date === 0 ? 0 : 1,
      logo_file: parsed.logo_file ?? null,
      hanko_file: parsed.hanko_file ?? null,
    };
  } catch {
    return null;
  }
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
    revision: row.revision ?? 1,
    issued_at: row.issued_at ?? null,
    issued_by: row.issued_by ?? null,
    issued_hash: row.issued_hash ?? null,
    issued_pdf_key: row.issued_pdf_key ?? null,
    issued_settings: parseIssuedSettings(row.issued_settings_json),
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

/** 描画前に読んだ revision と DB の revision が食い違ったときのエラー（VULN-01）。 */
export class InvoiceConflictError extends Error {
  constructor() {
    super('他の場所で更新されています。画面を再読み込みしてください。');
    this.name = 'InvoiceConflictError';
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
      line.traded_at ?? '',
      line.name,
      line.quantity_milli,
      line.unit,
      line.unit_price,
      line.tax_rate,
      line.tax_category ?? '',
    ]),
  ]);
}

export function saveInvoice(
  db: DatabaseSync,
  id: number,
  input: InvoiceInput,
  expectedRevision?: number | null,
): Invoice {
  const before = getInvoice(db, id);
  // revision の判定は発行済みロックより先に行う（Worker版 `saveInvoice` と同じ順序）。
  // 画面が読んだ版とDBが食い違えば、古い内容で上書きしない。
  if (before && expectedRevision != null && (before.revision ?? 1) !== expectedRevision) {
    throw new InvoiceConflictError();
  }
  // 発行済みは内容を変えられない（同一内容の保存は PDF 後の自動保存として通す）。
  // status はクライアントの値を保存しない（発行は PDF エンドポイントだけが行う）。
  if (before?.status === 'issued') {
    if (invoiceContent(before) !== invoiceContent(input)) throw new InvoiceLockedError();
    return before;
  }
  // ここで読んだ revision がこの保存の土台。expectedRevision 未送信（旧クライアント）なら読んだ版を使う。
  const expected = expectedRevision ?? before?.revision ?? 1;
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    const updated = db
      .prepare(
        `UPDATE invoices SET number = ?, issue_date = ?, due_date = ?, customer_json = ?, note = ?, updated_at = ?,
                revision = revision + 1
         WHERE id = ? AND revision = ? AND status = 'draft'`,
      )
      .run(
        input.number,
        input.issue_date,
        input.due_date,
        JSON.stringify(input.customer),
        input.note,
        now,
        id,
        expected,
      );
    // 描画・別保存と競合した場合は、明細の削除も行わずに巻き戻す（VULN-01）。
    if (updated.changes === 0) throw new InvoiceConflictError();

    db.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?').run(id);
    const insert = db.prepare(
      `INSERT INTO invoice_lines (invoice_id, position, item_id, traded_at, name, quantity_milli, unit, unit_price, tax_rate, tax_category)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    input.lines.forEach((line, index) => {
      insert.run(
        id,
        index,
        line.item_id,
        line.traded_at ?? '',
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
      `INSERT INTO invoice_lines (invoice_id, position, item_id, traded_at, name, quantity_milli, unit, unit_price, tax_rate, tax_category)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    source.lines.forEach((line, index) => {
      insert.run(
        newId,
        index,
        line.item_id,
        line.traded_at ?? '',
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
  settings?: Settings;
}

/**
 * 発行済みにし、発行時点の PDF ハッシュ・保存キー・日時を残す（issue #95）。
 *
 * `expectedRevision`（描画前に読んだ revision）が DB と食い違えば、描画中に内容が変わった
 * ということなので発行しない（VULN-01）。`requireDraft` のときは下書きのときだけ発行する。
 *
 * 再発行では `expectedIssuedHash`（描画前に読んだ issued_hash）も条件にする（Worker版と同じ）。
これが無いと、発行済みのまま revision が変わらない（saveInvoice は発行済みを通さない）ため、
2つの再発行が同じrevision を通って両方成功し、片方の PDF が捨てられる。
 */
export function markIssuedLocal(
  db: DatabaseSync,
  id: number,
  snapshot: IssuedSnapshot,
  expectedRevision?: number | null,
  options: { requireDraft?: boolean; expectedIssuedHash?: string | null } = {},
): void {
  const before = getInvoice(db, id);
  const expected = expectedRevision ?? before?.revision ?? 1;
  const at = new Date().toISOString();
  // revision 未指定・null のときも、読み直した版を条件にする。条件なし UPDATE はしない。
  const requireDraft = options.requireDraft !== false;
  const hashGuard =
    options.expectedIssuedHash === undefined
      ? ''
      : options.expectedIssuedHash === null
        ? ' AND issued_hash IS NULL'
        : ' AND issued_hash = ?';
  const params: (string | number | null)[] = [
    at,
    snapshot.actor ?? null,
    snapshot.hash,
    snapshot.key,
    snapshot.settings ? JSON.stringify(snapshot.settings) : null,
    at,
    id,
    expected,
  ];
  if (hashGuard.endsWith('?')) params.push(options.expectedIssuedHash as string);
  const result = db
    .prepare(
      `UPDATE invoices SET status = 'issued', issued_at = ?, issued_by = ?, issued_hash = ?, issued_pdf_key = ?, issued_settings_json = COALESCE(?, issued_settings_json), updated_at = ?
       WHERE id = ? AND revision = ?${requireDraft ? " AND status = 'draft'" : ''}${hashGuard}`,
    )
    .run(...params);
  if (result.changes === 0) throw new InvoiceConflictError();
}

/**
 * DB の issued_pdf_key にあるファイルを集める（孤児検出用）。
 */
export function issuedPdfKeysLocal(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT issued_pdf_key FROM invoices WHERE issued_pdf_key IS NOT NULL AND issued_pdf_key != ''")
    .all() as { issued_pdf_key: string }[];
  return new Set(rows.map((row) => row.issued_pdf_key));
}

/** 残った発行済み PDF を検出する結果。 */
export interface OrphanPdfScanResult {
  /** 検出時に残っていた相対キー（`issued/<id>/<hash>.pdf`）の一覧。 */
  orphans: string[];
  /** 判定つきの一覧。画面は削除できない理由をこれで表示する。 */
  entries: OrphanPdfEntry[];
  /** 列挙自体ができなかった場合のエラー本文。 */
  error?: string;
}

/** キーから請求書の最終発行日時を引く（残った PDF の90日判定用）。無い請求書は null。 */
function issuedAtByInvoiceLocal(db: DatabaseSync, keys: string[]): Map<number, string | null> {
  const found = new Map<number, string | null>();
  const ids = new Set<number>();
  for (const key of keys) {
    const id = invoiceIdFromIssuedPdfKey(key);
    if (id !== null) ids.add(id);
  }
  for (const id of ids) {
    const row = db.prepare('SELECT issued_at FROM invoices WHERE id = ?').get(id) as { issued_at: string | null } | undefined;
    found.set(id, row?.issued_at ?? null);
  }
  return found;
}

/**
 * `dataDir/issued` 配下を走査し、DBの issued_pdf_key に無い PDF を「残ったファイル」として返す。
 * PDFを書いたのに発行確定が競合で失敗し、削除も失敗したときに残る。
 * 列挙できなければ何も返さず（削除もしない）、`error` を返す。
 * 各ファイルは請求書の最終発行から90日以上経ったものだけ削除できる（スクリプトと同じ条件）。
 */
export function scanOrphanPdfs(dataDir: string, db: DatabaseSync, now: Date = new Date()): OrphanPdfScanResult {
  const base = path.join(dataDir, 'issued');
  if (!fs.existsSync(base)) return { orphans: [], entries: [] };
  const orphans: string[] = [];
  try {
    const known = issuedPdfKeysLocal(db);
    const stack: string[] = [base];
    while (stack.length) {
      const dir = stack.pop()!;
      const entriesOfDir = fs.readdirSync(dir);
      for (const name of entriesOfDir) {
        const full = path.join(dir, name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) continue; // リンク先は辿らない
        if (stat.isDirectory()) {
          stack.push(full);
        } else if (name.endsWith('.pdf')) {
          const rel = path.relative(dataDir, full).split(path.sep).join('/');
          if (!known.has(rel)) orphans.push(rel);
        }
      }
    }
  } catch (error) {
    return { orphans: [], entries: [], error: error instanceof Error ? error.message : String(error) };
  }
  orphans.sort();
  const entries = entriesForOrphans(orphans, issuedAtByInvoiceLocal(db, orphans), now);
  return { orphans, entries };
}

/**
 * 残った PDF を1件削除する。DBに登録されているキーは消さない。
 * 最終発行から90日経っていないもの（日付が分からないものを含む）も消さない。
 * `dataDir` の外を指定されたら消さずに false を返す。
 */
export function normalizePdfKey(key: string): string | null {
  // 空要素や '.' は落とし、`..` は弾く。これで `issued/1//keep.pdf` のような
  // 表記揺れが登録済みキーの照合を外れない。
  const parts = key.split('/').filter((part) => part !== '' && part !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return parts.join('/');
}

export function deleteOrphanPdf(dataDir: string, db: DatabaseSync, key: string, now: Date = new Date()): boolean {
  const normalizedKey = normalizePdfKey(key);
  if (!normalizedKey || !normalizedKey.startsWith('issued/') || !normalizedKey.endsWith('.pdf')) return false;
  // DB側の登録キーも正規化してから比べる（登録側に表記揺れがあっても同値として扱う）。
  const known = new Set([...issuedPdfKeysLocal(db)].map(normalizePdfKey).filter((k): k is string => k != null));
  if (known.has(normalizedKey)) return false;
  // 画面を経由しないリクエストでも90日ルールを守る（スクリプトと同じ条件）。
  const invoiceId = invoiceIdFromIssuedPdfKey(normalizedKey);
  const issuedAt = invoiceId !== null ? issuedAtByInvoiceLocal(db, [normalizedKey]).get(invoiceId) ?? null : null;
  if (!judgeOrphanPdf(normalizedKey, issuedAt, now).eligible) return false;
  const full = path.resolve(dataDir, normalizedKey.split('/').join(path.sep));
  const base = path.resolve(dataDir, 'issued');
  if (!full.startsWith(base + path.sep)) return false;
  try {
    fs.rmSync(full, { force: true });
    return true;
  } catch {
    return false;
  }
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

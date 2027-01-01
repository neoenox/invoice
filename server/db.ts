import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  company_name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  tel TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  registration_no TEXT NOT NULL DEFAULT '',
  bank_info TEXT NOT NULL DEFAULT '',
  default_note TEXT NOT NULL DEFAULT '',
  show_net_amount INTEGER NOT NULL DEFAULT 0,
  show_issue_date INTEGER NOT NULL DEFAULT 1,
  show_due_date INTEGER NOT NULL DEFAULT 1,
  logo_file TEXT,
  hanko_file TEXT
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT '',
  honorific TEXT NOT NULL DEFAULT '御中',
  postal_code TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  unit_price INTEGER NOT NULL DEFAULT 0,
  tax_rate INTEGER NOT NULL DEFAULT 10,
  tax_category TEXT NOT NULL DEFAULT '',
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  issue_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  customer_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  issued_at TEXT,
  issued_by TEXT,
  issued_hash TEXT,
  issued_pdf_key TEXT,
  issued_settings_json TEXT
);

CREATE TABLE IF NOT EXISTS invoice_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  item_id INTEGER,
  traded_at TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  quantity_milli INTEGER NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT '',
  unit_price INTEGER NOT NULL DEFAULT 0,
  tax_rate INTEGER NOT NULL DEFAULT 10,
  tax_category TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_invoice_lines_invoice ON invoice_lines(invoice_id);
CREATE INDEX IF NOT EXISTS idx_invoices_issue_date ON invoices(issue_date);
`;

export function openDb(dataDir: string): DatabaseSync {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'invoice.db'));
  db.exec('PRAGMA journal_mode = WAL');
  // 別プロセス（バックアップ・DBビューア等）がロックを持っていても即エラーにしない。
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  // 既存の DB には CREATE TABLE IF NOT EXISTS で列が増えないので、後から足した列はここで補う。
  addMissingColumns(db);
  db.prepare('INSERT OR IGNORE INTO settings (id) VALUES (1)').run();
  return db;
}

/** 既存 DB に後から足した列を補う（新規 DB は SCHEMA で作られている）。 */
function addMissingColumns(db: DatabaseSync): void {
  // SAFETY: PRAGMA table_info は `name` 列を持つ行を返すが、node:sqlite の戻り値は unknown。
  const lineColumns = db.prepare('PRAGMA table_info(invoice_lines)').all() as { name: string }[];
  if (!lineColumns.some((entry) => entry.name === 'tax_category')) {
    db.exec("ALTER TABLE invoice_lines ADD COLUMN tax_category TEXT NOT NULL DEFAULT ''");
  }
  if (!lineColumns.some((entry) => entry.name === 'traded_at')) {
    db.exec("ALTER TABLE invoice_lines ADD COLUMN traded_at TEXT NOT NULL DEFAULT ''");
  }
  const itemColumns = db.prepare('PRAGMA table_info(items)').all() as { name: string }[];
  if (!itemColumns.some((entry) => entry.name === 'tax_category')) {
    db.exec("ALTER TABLE items ADD COLUMN tax_category TEXT NOT NULL DEFAULT ''");
  }
  const invoiceColumns = db.prepare('PRAGMA table_info(invoices)').all() as { name: string }[];
  if (!invoiceColumns.some((entry) => entry.name === 'revision')) {
    db.exec('ALTER TABLE invoices ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  }
  if (!invoiceColumns.some((entry) => entry.name === 'issued_at')) {
    db.exec('ALTER TABLE invoices ADD COLUMN issued_at TEXT');
  }
  if (!invoiceColumns.some((entry) => entry.name === 'issued_by')) {
    db.exec('ALTER TABLE invoices ADD COLUMN issued_by TEXT');
  }
  if (!invoiceColumns.some((entry) => entry.name === 'issued_hash')) {
    db.exec('ALTER TABLE invoices ADD COLUMN issued_hash TEXT');
  }
  if (!invoiceColumns.some((entry) => entry.name === 'issued_pdf_key')) {
    db.exec('ALTER TABLE invoices ADD COLUMN issued_pdf_key TEXT');
  }
  if (!invoiceColumns.some((entry) => entry.name === 'issued_settings_json')) {
    db.exec('ALTER TABLE invoices ADD COLUMN issued_settings_json TEXT');
  }
  const settingsColumns = db.prepare('PRAGMA table_info(settings)').all() as { name: string }[];
  if (!settingsColumns.some((entry) => entry.name === 'show_net_amount')) {
    db.exec('ALTER TABLE settings ADD COLUMN show_net_amount INTEGER NOT NULL DEFAULT 0');
  }
  if (!settingsColumns.some((entry) => entry.name === 'show_issue_date')) {
    db.exec('ALTER TABLE settings ADD COLUMN show_issue_date INTEGER NOT NULL DEFAULT 1');
  }
  if (!settingsColumns.some((entry) => entry.name === 'show_due_date')) {
    db.exec('ALTER TABLE settings ADD COLUMN show_due_date INTEGER NOT NULL DEFAULT 1');
  }
}

/** 起動時に1日1回、一貫性のあるDBコピーを取る。直近7世代を保持。 */
export function backupDaily(db: DatabaseSync, dataDir: string, today = new Date()): void {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });

  const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
  const target = path.join(dir, `invoice-${stamp}.db`);
  if (!fs.existsSync(target)) {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  }

  const kept = fs
    .readdirSync(dir)
    .filter((name) => /^invoice-\d{8}\.db$/.test(name))
    .sort();
  for (const name of kept.slice(0, Math.max(0, kept.length - 7))) {
    fs.rmSync(path.join(dir, name));
  }
}

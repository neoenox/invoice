-- 請求書番号の一意制約を「全ユーザー共通」から「ユーザーごと」に張り替える。
-- SQLite は制約を変更できないため、テーブルを作り直して移す。
--
-- 注意: invoice_lines.invoice_id は invoices(id) を ON DELETE CASCADE で参照する。
-- invoices を DROP すると明細がすべて消えるので、いったん退避してから戻す。

PRAGMA defer_foreign_keys = on;

-- 1. 明細を退避する（DROP より前に行う）。
CREATE TABLE invoice_lines_backup AS SELECT * FROM invoice_lines;

-- 2. 新しい制約で請求書テーブルを作る。
CREATE TABLE invoices_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER,
  number TEXT NOT NULL,
  issue_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  customer_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_id, number)
);

INSERT INTO invoices_new (id, owner_id, number, issue_date, due_date, status, customer_json, note, created_at, updated_at)
SELECT id, owner_id, number, issue_date, due_date, status, customer_json, note, created_at, updated_at
FROM invoices;

-- 3. 旧テーブルを落とす（この時点で invoice_lines の行は CASCADE で消える）。
DROP TABLE invoices;
ALTER TABLE invoices_new RENAME TO invoices;

-- 4. 退避した明細を戻す。請求書 id はそのまま残しているので参照は保たれる。
INSERT INTO invoice_lines (id, invoice_id, position, item_id, name, quantity_milli, unit, unit_price, tax_rate)
SELECT id, invoice_id, position, item_id, name, quantity_milli, unit, unit_price, tax_rate
FROM invoice_lines_backup;

DROP TABLE invoice_lines_backup;

CREATE INDEX IF NOT EXISTS idx_invoices_issue_date ON invoices(issue_date);
CREATE INDEX IF NOT EXISTS idx_invoices_owner ON invoices(owner_id, issue_date);

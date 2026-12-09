-- 請求書番号の一意制約を「全ユーザー共通」から「ユーザーごと」に張り替える。
-- SQLite は制約を変更できないため、テーブルを作り直して移す。

PRAGMA defer_foreign_keys = on;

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

DROP TABLE invoices;
ALTER TABLE invoices_new RENAME TO invoices;

CREATE INDEX IF NOT EXISTS idx_invoices_issue_date ON invoices(issue_date);
CREATE INDEX IF NOT EXISTS idx_invoices_owner ON invoices(owner_id, issue_date);

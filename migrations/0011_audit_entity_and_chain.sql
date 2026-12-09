-- 請求書以外の変更（設定・顧客・品目・ユーザー）も監査ログに残す（issue #21）。
-- invoice_id を NULL 許容にし、対象を entity / entity_id で表す。
-- あわせて改ざん検知用のハッシュ鎖（prev_hash → hash）を持たせる。
--
-- SQLite は NOT NULL 制約を後から外せないため、テーブルを作り直す。
CREATE TABLE audit_log_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER,
  entity TEXT NOT NULL DEFAULT 'invoice',
  entity_id INTEGER,
  invoice_id INTEGER,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  at TEXT NOT NULL,
  actor TEXT,
  prev_hash TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL DEFAULT ''
);

INSERT INTO audit_log_new (id, owner_id, invoice_id, action, before_json, after_json, at, actor)
SELECT id, owner_id, invoice_id, action, before_json, after_json, at, actor FROM audit_log;

DROP TABLE audit_log;
ALTER TABLE audit_log_new RENAME TO audit_log;

CREATE INDEX IF NOT EXISTS idx_audit_log_owner ON audit_log(owner_id, at);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(owner_id, entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_invoice ON audit_log(invoice_id, at);

-- ユーザーごとにデータを分離する（請求書・顧客・品目・設定）

ALTER TABLE invoices ADD COLUMN owner_id INTEGER;
ALTER TABLE customers ADD COLUMN owner_id INTEGER;
ALTER TABLE items ADD COLUMN owner_id INTEGER;
ALTER TABLE audit_log ADD COLUMN owner_id INTEGER;

-- 既存データは最も古いユーザーのものとして割り当てる
UPDATE invoices SET owner_id = (SELECT MIN(id) FROM users) WHERE owner_id IS NULL;
UPDATE customers SET owner_id = (SELECT MIN(id) FROM users) WHERE owner_id IS NULL;
UPDATE items SET owner_id = (SELECT MIN(id) FROM users) WHERE owner_id IS NULL;
UPDATE audit_log SET owner_id = (SELECT MIN(id) FROM users) WHERE owner_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_invoices_owner ON invoices(owner_id, issue_date);
CREATE INDEX IF NOT EXISTS idx_customers_owner ON customers(owner_id);
CREATE INDEX IF NOT EXISTS idx_items_owner ON items(owner_id);

-- 設定もユーザーごとに持つ（従来の settings はローカル版が使うので残す）
CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY,
  company_name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  tel TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  registration_no TEXT NOT NULL DEFAULT '',
  bank_info TEXT NOT NULL DEFAULT '',
  default_note TEXT NOT NULL DEFAULT '',
  logo_file TEXT,
  hanko_file TEXT
);

-- 既存の設定は最初のユーザーに引き継ぐ（ユーザーが居ないときは何もしない）
INSERT OR IGNORE INTO user_settings
  (user_id, company_name, address, tel, email, registration_no, bank_info, default_note, logo_file, hanko_file)
SELECT (SELECT MIN(id) FROM users), company_name, address, tel, email, registration_no, bank_info, default_note,
       logo_file, hanko_file
FROM settings
WHERE id = 1 AND EXISTS (SELECT 1 FROM users);

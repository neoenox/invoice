-- 発行時の会社情報・振込先などを保存し、発行済み請求書の Excel を固定する。
ALTER TABLE invoices ADD COLUMN issued_settings_json TEXT;

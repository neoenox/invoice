-- 発行した時点の PDF（証憑）を保存し、再出力は同じものを返す（issue #12）。
-- 内容・発行者・日時・ハッシュを請求書に持たせ、KV に PDF の実体を置く。
ALTER TABLE invoices ADD COLUMN issued_at TEXT;
ALTER TABLE invoices ADD COLUMN issued_by TEXT;
ALTER TABLE invoices ADD COLUMN issued_hash TEXT;
ALTER TABLE invoices ADD COLUMN issued_pdf_key TEXT;

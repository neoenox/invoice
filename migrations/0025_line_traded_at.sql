-- 明細の先頭に取引日時（YYYY-MM-DDTHH:mm）を持たせる。空文字は未入力。
ALTER TABLE invoice_lines ADD COLUMN traded_at TEXT NOT NULL DEFAULT '';

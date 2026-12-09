-- 税率0%の明細に「非課税 / 不課税 / 免税 / 対象外」を区別して持たせる（issue #20）。
-- 空文字は従来どおり「非課税」として扱う（既存データは空のまま）。
ALTER TABLE invoice_lines ADD COLUMN tax_category TEXT NOT NULL DEFAULT '';

-- 品目マスタにも 0% の税区分（非課税・不課税・免税・対象外）を持たせる（issue #75）。
-- 8% / 10% の品目は空（''）に揃える。既存の 0% 品目は空 = 「非課税」として扱う。
ALTER TABLE items ADD COLUMN tax_category TEXT NOT NULL DEFAULT '';

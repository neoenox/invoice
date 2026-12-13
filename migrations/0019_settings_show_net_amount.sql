-- ご請求金額に税抜金額を併記するかの設定（税込・税抜の併記）。
--
-- 0（既定）= これまでどおり「¥110,000（税込）」だけを出す。
-- 1 = 「¥110,000（税込）」に加えて「税抜 ¥100,000」を併記する。
--
-- 設定は発行元の既定として持ち、請求書ごとには持たない。
-- 発行済み PDF は発行時のスナップショットなので、この設定を変えても変わらない。
ALTER TABLE user_settings ADD COLUMN show_net_amount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN show_net_amount INTEGER NOT NULL DEFAULT 0;

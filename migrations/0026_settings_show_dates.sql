-- 帳票に発行日・支払期限を表示するかの設定。
--
-- 1（既定）= これまでどおり表示する。
-- 0 = 帳票に表示しない。
--
-- 設定は発行元の既定として持ち、請求書ごとには持たない。
-- 発行済み PDF は発行時のスナップショットなので、この設定を変えても変わらない。
ALTER TABLE user_settings ADD COLUMN show_issue_date INTEGER NOT NULL DEFAULT 1;
ALTER TABLE user_settings ADD COLUMN show_due_date INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN show_issue_date INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN show_due_date INTEGER NOT NULL DEFAULT 1;

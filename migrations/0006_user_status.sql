-- 承認制: 登録しただけでは使えず、管理者が承認すると有効になる
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';

-- 許可メール方式は廃止
DROP TABLE IF EXISTS allowed_emails;

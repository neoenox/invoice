-- 役割: トークン付きで登録した人 = admin、許可メールで登録した人 = user
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';

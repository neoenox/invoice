-- 許可式サインアップ: 管理者が「許可するメールアドレス」を登録し、本人が自分でパスワードを決める
CREATE TABLE IF NOT EXISTS allowed_emails (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

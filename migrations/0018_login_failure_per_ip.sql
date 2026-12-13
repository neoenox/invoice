-- ログイン失敗の回数制限を「メール + IP」単位にする（issue #120）。
--
-- 0015 ではメールアドレス単体を主キーにしていたため、未認証の第三者が
-- 任意のメールアドレスで失敗を積み上げるだけで、正規ユーザーの
-- パスワードログインを塞げた（認証妨害）。IP をキーに加えて、
-- 第三者の失敗が本人を締め出さないようにする。
--
-- 既存行は IP を持たないため引き継がない（15分で失効する短期データで、
-- 引き継いでも「誰の IP か」が不明な行が残るだけ）。
CREATE TABLE IF NOT EXISTS login_failures_per_ip (
  email TEXT NOT NULL,
  ip TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (email, ip)
);

DROP TABLE IF EXISTS login_failures;

ALTER TABLE login_failures_per_ip RENAME TO login_failures;

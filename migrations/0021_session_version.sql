-- セッションの版（issue #114）。
--
-- セッション Cookie の署名対象にこの値を含める。パスワード変更・管理者リセットで
-- 値を進めると、変更前に発行した Cookie が（署名も期限も正しくても）失効する。
ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1;

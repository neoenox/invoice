-- サインアップの試行を IP 単位で数える（issue #122）。
--
-- 未認証の第三者が pending ユーザーを無限に作り、承認画面と D1 容量を埋められる
-- 状態だった。IP ごとの回数と pending の総数で上限を設ける。
-- 1時間より古い行は次の試行時に削除する（判定に使わないため）。
CREATE TABLE IF NOT EXISTS signup_attempts (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS signup_attempts_ip_at ON signup_attempts (ip, at);

-- ログイン失敗の回数制限を KV から D1 へ移す（issue #44）。
--
-- KV の GET → PUT では「読んでから書く」ので、同時に試行されると失敗回数が
-- 取りこぼされる（総当たりの速度を上げられる）。1 行 1 メールアドレスにして、
-- 加算を 1 文の upsert（ON CONFLICT DO UPDATE）で行い、DB 側で原子的に数える。
-- 期限切れ（expires_at <= now）の行は次の失敗時に 1 へ戻し、成功時に削除する。
CREATE TABLE IF NOT EXISTS login_failures (
  email TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);

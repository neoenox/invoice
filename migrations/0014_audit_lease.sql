-- 監査ログの鎖が並行保存で分岐するのを防ぐ（issue #42）。
--
-- 監査ログは「直前の行の hash を読む → 計算 → INSERT」なので、同時に2つの操作が走ると
-- 同じ prev_hash を親にした行が2つできる。既存の pdf_leases と同じく、D1 の書き込み
-- 直列化 + INSERT OR IGNORE で所有者単位のリースを取り、read+write を直列化する。
-- プロセスが落ちたリースは expires_at で回収する。
CREATE TABLE IF NOT EXISTS audit_lease (
  owner_id INTEGER PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

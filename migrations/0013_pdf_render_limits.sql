-- PDF 生成の回数制限と同時実行制御（issue #15）。
--
-- Browser Rendering の無料枠はアカウント共有（1日10分）なので、
-- 1人が連打すると全員の PDF 出力が止まる。D1 は書き込みが直列化されるため、
-- 「slot を INSERT OR IGNORE で取る」だけで原子的なセマフォになる（KV では CAS ができない）。

-- 生成中リース。slot = 0..N-1 の固定枠で、expires_at を過ぎたら回収する。
CREATE TABLE IF NOT EXISTS pdf_leases (
  slot INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 生成の試行履歴（1時間あたりの回数を数える）。
CREATE TABLE IF NOT EXISTS pdf_render_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pdf_render_log_owner ON pdf_render_log(owner_id, at);

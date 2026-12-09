-- 楽観ロック用のリビジョン（issue #7）。
-- クライアントは自身が読んだ revision を保存時に送り、サーバーは一致しなければ 409 で拒否する。
-- 既存の行は 1 から始まる。

ALTER TABLE invoices ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

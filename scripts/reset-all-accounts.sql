-- 全アカウントと付随データを削除し、初期登録からやり直せる状態にする。
--
-- 実行（本番 D1）:
--   npx wrangler d1 execute invoice --remote --file=scripts/reset-all-accounts.sql -y
--
-- 消えるもの: users / user_settings / invoices / invoice_lines / customers / items の全行、
--             login_failures / signup_attempts / audit_lease / pdf_leases / pdf_render_log。
-- 残すもの: audit_log（証憑の履歴。発行済み請求書の削除はここに残る）。
--           KV の image/* と issued/* は別手順で消す（README の「全アカウントのリセット」）。
--
-- users.id は AUTOINCREMENT なので、新しく作る最初の管理者は古い id を再利用しない
-- （sqlite_sequence は消さない）。
--
-- 最後の管理者ガード（migrations/0020 の users_keep_last_admin）は role = 'admin' の行の
-- DELETE で発動するため、先に role を 'user' に変えてから消す。トリガ自体は消さない。

UPDATE users SET role = 'user';

DELETE FROM invoice_lines;
DELETE FROM invoices;
DELETE FROM customers;
DELETE FROM items;
DELETE FROM user_settings;
DELETE FROM users;
DELETE FROM login_failures;
DELETE FROM signup_attempts;
DELETE FROM audit_lease;
DELETE FROM pdf_leases;
DELETE FROM pdf_render_log;

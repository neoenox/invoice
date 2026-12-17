-- 帳票のご請求金額に税込と税抜を並べて出すのを標準にする。
--
-- 0019 で追加した「税抜金額も併記する」設定は既定オフだったので、
-- 既存の設定をオンに切り替える。これからは「¥110,000（税込）税抜 ¥100,000」と出る。
-- 設定画面のチェックを外せば、これまでどおり税込だけに戻せる。
UPDATE settings SET show_net_amount = 1 WHERE show_net_amount = 0;
UPDATE user_settings SET show_net_amount = 1 WHERE show_net_amount = 0;

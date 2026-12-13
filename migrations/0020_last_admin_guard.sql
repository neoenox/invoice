-- 最後の管理者を消せないようにする（issue #115）。
--
-- ルート側で「管理者が2人以上いるか」を確認してから削除していたため、2人の管理者が
-- 互いを同時に削除すると、両方が「2人いる」と判断して通過し、管理者が0人になり得た。
-- 判定と削除を DB 側で1つの操作にまとめ、並行削除でも片方だけしか成功しないようにする。
-- batch の中で ABORT すれば、その batch 全体（子データ・監査ログ）が巻き戻る。
CREATE TRIGGER IF NOT EXISTS users_keep_last_admin
BEFORE DELETE ON users
WHEN OLD.role = 'admin'
  AND (SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active') <= 1
BEGIN
  SELECT RAISE(ABORT, 'last_admin');
END;

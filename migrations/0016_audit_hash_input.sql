-- 請求書の作成・複製を1つの batch（トランザクション）で確定させる（issue #68）。
--
-- 監査ハッシュは請求書 id を含むが、id は INSERT の後でしか分からない。batch にまとめるため、
-- この2経路だけは id を空にした入力をハッシュし、その入力をそのまま保存して検算できるようにする。
-- 他の行は NULL（従来どおり列からハッシュを再計算する）。
ALTER TABLE audit_log ADD COLUMN hash_input TEXT;

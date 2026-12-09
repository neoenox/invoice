-- 複数ユーザー対応: 監査ログに「誰が」を残す
ALTER TABLE audit_log ADD COLUMN actor TEXT;

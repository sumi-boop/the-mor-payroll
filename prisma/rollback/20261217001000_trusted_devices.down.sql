-- ロールバック: 従業員の「この端末でログインを保持」(信頼済み端末の表と、app_auth.trusted_device_* の関数)を取り除く。
-- 順序: 本ファイル → 20261217000900 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217001000_trusted_devices` で履歴を戻す。
-- 注意:
--   - 全員の端末保持が失効する(従業員は次回からパスワード+2FAで入り直す。データの損失はない)。
--   - 監査ログ(trusted_device_issued / _restored / _revoked)は削除しない。
--   - アプリも旧版(本migration以前)へ戻すこと(新しいアプリは trusted_device_* 関数を前提にする。無い場合は端末保持が使えないだけで、通常ログインは動く)。
-- 2回流しても失敗しない(IF EXISTS)。
DROP FUNCTION IF EXISTS app_auth.trusted_device_session_valid(text, text, text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.trusted_device_revoke(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.trusted_device_authenticate(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.trusted_device_issue(text, text, text, timestamptz);
DROP TABLE IF EXISTS public.trusted_devices;

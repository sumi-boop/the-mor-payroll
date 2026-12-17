-- ロールバック: 通知(notifications / notification_deliveries / notification_preferences / user_contacts)とDB関数・列を取り除く。
-- 順序: 20261217000600 の down → 本ファイル → 20261217000400 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000500_notification_outbox` で履歴を戻す。
-- 注意: 受信箱・配信履歴・通知設定・連絡先メール(暗号化)・shift_periods.submitDeadline(提出締切)は失われる。実行前にバックアップが必要。
DROP FUNCTION IF EXISTS app_notify.enqueue(text, text, text[], text, text, text);
DROP FUNCTION IF EXISTS app_notify._enqueue(text, text, text, text[], text, text, text);
DROP FUNCTION IF EXISTS app_notify._enqueue_secret_mail(text, text, text, text, text, text, text, text, text, integer, timestamp);
DROP FUNCTION IF EXISTS app_notify.scan_shift_deadlines(timestamptz);
DROP FUNCTION IF EXISTS app_notify.claim_deliveries(timestamptz, integer);
DROP FUNCTION IF EXISTS app_notify.finish_delivery(text, timestamptz, boolean, text, text, text);
DROP FUNCTION IF EXISTS app_notify.block_delivery(text, text);
DROP FUNCTION IF EXISTS app_notify.sync_provider_state(boolean);
DROP FUNCTION IF EXISTS app_notify.retry_delivery(text);
DROP FUNCTION IF EXISTS app_notify.purge_expired(timestamptz);
DROP FUNCTION IF EXISTS app_notify.record_tick(timestamptz, jsonb);
DROP FUNCTION IF EXISTS app_notify.last_tick();
DROP TABLE IF EXISTS app_notify.scheduler_state;
DROP TABLE IF EXISTS public.notification_deliveries;
DROP TABLE IF EXISTS public.notifications;
DROP TABLE IF EXISTS public.notification_preferences;
DROP TABLE IF EXISTS public.user_contacts;
DROP FUNCTION IF EXISTS app_guard.delivery_guard();
ALTER TABLE public.shift_periods DROP COLUMN IF EXISTS "submitDeadline";
DROP SCHEMA IF EXISTS app_notify;

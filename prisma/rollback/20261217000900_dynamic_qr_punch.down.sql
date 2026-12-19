-- ロールバック: 動的QR打刻(表示セッション・打刻確認・打刻の表示セッション列・DBの直接打刻禁止トリガー)を取り除く。
-- 順序: 本ファイル → 20261217000800 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000900_dynamic_qr_punch` で履歴を戻す。
-- 注意:
--   - 表示セッションと、店長の打刻確認(punch_reviews)の履歴は失われる。実行前にバックアップを取ること。
--   - time_events の「どの店舗端末で打刻したか」(deviceSessionId)も失われる。打刻そのもの(時刻・種類・店舗)は残る。
--     監査ログの punch 操作(detail に端末IDを含む)は削除しない。
--   - ロールバック後は、DBがQRなしの直接打刻を拒否しなくなる。アプリも旧版(本migration以前)へ戻すこと
--     (新しいアプリは deviceSessionId 列を前提にする)。
-- 2回流しても失敗しない(IF EXISTS)。
DROP TRIGGER IF EXISTS trg_time_event_punch_guard ON public.time_events;
DROP FUNCTION IF EXISTS app_guard.time_event_punch_guard();
DROP TABLE IF EXISTS public.punch_reviews;
DROP FUNCTION IF EXISTS app_guard.punch_review_guard();
ALTER TABLE public.time_events DROP CONSTRAINT IF EXISTS "time_events_deviceSessionId_fkey";
DROP INDEX IF EXISTS public."time_events_deviceSessionId_idx";
ALTER TABLE public.time_events DROP COLUMN IF EXISTS "deviceSessionId";
DROP TABLE IF EXISTS public.punch_display_sessions;
DROP FUNCTION IF EXISTS app_guard.punch_display_guard();
DROP FUNCTION IF EXISTS app_punch.authenticate_display(text, timestamptz);
DROP FUNCTION IF EXISTS app_punch.session_state(text, timestamptz);
DROP SCHEMA IF EXISTS app_punch;

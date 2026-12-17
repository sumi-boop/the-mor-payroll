-- ロールバック: 契約・課金(Stripe Billing)の保存層を取り除く。
-- 順序: 本ファイル → 20261217000100 の down → 20261216000400 の down → 0300 → 0200 → 0100 の down(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000200_billing_stripe` で履歴を戻す。
-- 注意: 契約状態(billing_accounts)・Checkout の対応(billing_checkout_sessions)・処理済みWebhookイベントの台帳は失われる。
--       Stripe側の契約・顧客は残る(請求は止まらない)。本番での実行前にバックアップと、Stripe側の契約状況の控えが必要(down SQL は構造だけを戻す)。
--       実行すると、Webhookで同期していた利用権限の根拠も無くなる。公開中の環境では、先にアプリ側の課金機能(TALMO_ENFORCE_SUBSCRIPTION)を false にすること。
DROP SCHEMA IF EXISTS app_billing CASCADE;   -- webhook_events と begin_checkout / attach_checkout / fail_checkout / is_entitled / apply_event
DROP TABLE IF EXISTS public.billing_checkout_sessions;
DROP TABLE IF EXISTS public.billing_accounts;
DROP FUNCTION IF EXISTS app_guard.billing_checkout_guard();
DROP FUNCTION IF EXISTS app_guard.billing_account_guard();

-- ロールバック: 個人ページの「パスワード変更」(本人宛て再設定の申請)のDB関数を取り除く。
-- 順序: 本ファイル → 20261217001000 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217001100_own_password_reset_request` で履歴を戻す。
-- 注意: 発行済みの再設定リンク・監査ログは削除しない(リンクは期限30分で失効する)。アプリも旧版へ戻すこと(新しいアプリはこの関数を前提にする)。
-- 2回流しても失敗しない(IF EXISTS)。
DROP FUNCTION IF EXISTS app_auth.request_own_password_reset(text, text, timestamptz, text, text, text, integer);

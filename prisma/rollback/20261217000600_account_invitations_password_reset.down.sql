-- ロールバック: 従業員の招待・パスワード再設定(account_invitations / password_reset_tokens)と関連のDB関数・トリガーを取り除く。
-- 順序: 本ファイル → 20261217000500 の down → 20261217000400 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000600_account_invitations_password_reset` で履歴を戻す。
-- 注意: 未使用の招待・再設定トークンは失われる(再発行が必要)。招待で作成済みの利用者(users)・連絡先は残る。
--       migration で行った「退職済み従業員に紐付く利用者の無効化」は元に戻さない(無効のまま。必要なら管理者が個別に有効化する)。
DROP POLICY IF EXISTS manager_token_mail_read ON public.notification_deliveries;
DROP FUNCTION IF EXISTS app_auth.create_invitation(text, text, text, text, timestamptz, text, integer, boolean, text, text, text, integer);
DROP FUNCTION IF EXISTS app_auth.revoke_invitation(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.inspect_invitation(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.accept_invitation(text, timestamptz, text, text, text, text, boolean);
DROP FUNCTION IF EXISTS app_auth.issue_password_reset(text, text, text, timestamptz, text, text, text, integer);
DROP FUNCTION IF EXISTS app_auth.revoke_password_reset(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.request_password_reset(text, text, text, timestamptz, text, text, text, integer);
DROP FUNCTION IF EXISTS app_auth.inspect_password_reset(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.complete_password_reset(text, timestamptz, text);
DROP TRIGGER IF EXISTS trg_resign_deactivates_user ON public.employees;
DROP FUNCTION IF EXISTS app_guard.resign_deactivates_user();
DROP TABLE IF EXISTS public.password_reset_tokens;
DROP TABLE IF EXISTS public.account_invitations;
DROP FUNCTION IF EXISTS app_guard.token_terminal_guard();
DROP FUNCTION IF EXISTS app_notify._cancel_secret_mail(text, text, text[]);
DROP FUNCTION IF EXISTS app_auth._can_manage_employee(text, text, text);

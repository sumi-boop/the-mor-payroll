-- ロールバック: アプリ2FA(TOTP・回復コード)・セッション失効用バージョン・break-glass 記録を取り除く。
-- 順序: 本ファイル → 20261217000600 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000700_two_factor_auth` で履歴を戻す。
-- 注意:
--   - 2FA の登録(暗号化秘密・回復コードhash)と break_glass_events(緊急解除の証跡)は失われる。実行前にバックアップを取り、証跡は別途保管すること。
--     ロールバック後は 2FA 必須の強制も無くなる(アプリを旧版へ戻さない限り、特権ロールがパスワードだけで入れる状態になる点に注意)。
--   - users.sessionVersion / twoFactorVersion の列が消えるため、アプリのコードも旧版(本migration以前)へ戻すこと。
-- 2回流しても失敗しない(IF EXISTS)。
-- 最小権限化(§13)を元に戻す
GRANT DELETE ON public.attendance_closes, public.attendance_corrections, public.attendance_records, public.deduction_decisions,
  public.employee_stores, public.fixed_shifts, public.monthly_overtime_inputs, public.pay_rules, public.pay_terms, public.payroll_runs,
  public.shift_change_logs, public.shift_periods, public.shift_preferences, public.shift_publications, public.store_managers, public.time_events
  TO talmo_app;
GRANT UPDATE ON public.audit_logs TO talmo_batch;
DROP FUNCTION IF EXISTS app_auth.break_glass_execute(text, text, text, text, text, text, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS app_private.break_glass_mutate(text, text, text, text, text, text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS app_private.break_glass_canonical(text, text, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS app_private.hmac_sha256(bytea, bytea);
DROP TABLE IF EXISTS app_private.break_glass_approver; -- 登録した承認者の秘密も失われる(再登録が必要)
DROP FUNCTION IF EXISTS app_auth.two_factor_disable(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.two_factor_confirm(text, bigint, jsonb, timestamptz);
DROP FUNCTION IF EXISTS app_auth.two_factor_begin_setup(text, text, integer, timestamptz);
DROP FUNCTION IF EXISTS app_auth.two_factor_revoke_recovery(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.two_factor_regenerate_recovery(text, jsonb, timestamptz);
DROP FUNCTION IF EXISTS app_auth.two_factor_use_recovery(text, text, text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.two_factor_list_recovery(text);
DROP FUNCTION IF EXISTS app_auth.two_factor_succeed(text, bigint, text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.two_factor_record_failure(text, text, text);
DROP FUNCTION IF EXISTS app_auth.two_factor_begin_attempt(text, timestamptz, integer);
DROP FUNCTION IF EXISTS app_auth.two_factor_status(text, timestamptz);

-- 認証用の読取を、本migration以前の列構成へ戻す
DROP FUNCTION IF EXISTS app_auth.find_user_by_login(text);
DROP FUNCTION IF EXISTS app_auth.find_user_by_id(text);
CREATE FUNCTION app_auth.find_user_by_login(p_login text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT u.id, u."loginId", u.name, u."passwordHash", u.role, u."isActive", u."companyId", u."employeeId" FROM public.users u WHERE u."loginId" = p_login $$;
CREATE FUNCTION app_auth.find_user_by_id(p_id text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT u.id, u."loginId", u.name, u."passwordHash", u.role, u."isActive", u."companyId", u."employeeId" FROM public.users u WHERE u.id = p_id $$;
REVOKE ALL ON FUNCTION app_auth.find_user_by_login(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_auth.find_user_by_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_login(text) TO talmo_app, talmo_batch;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_id(text) TO talmo_app, talmo_batch;

DROP FUNCTION IF EXISTS app_auth._tf_replace_recovery(text, text, jsonb, timestamp, integer);
DROP FUNCTION IF EXISTS app_auth._tf_audit(text, text, text, text);
DROP FUNCTION IF EXISTS app_auth._tf_company(text);
DROP TABLE IF EXISTS public.break_glass_events;
DROP TABLE IF EXISTS public.two_factor_recovery_codes;
DROP TABLE IF EXISTS public.user_two_factor;
DROP FUNCTION IF EXISTS app_guard.append_only();
DROP FUNCTION IF EXISTS app_guard.recovery_code_guard();
DROP TRIGGER IF EXISTS trg_users_security_versions ON public.users;
DROP FUNCTION IF EXISTS app_guard.users_security_versions();
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_security_versions_check;
ALTER TABLE public.users DROP COLUMN IF EXISTS "twoFactorVersion";
ALTER TABLE public.users DROP COLUMN IF EXISTS "sessionVersion";

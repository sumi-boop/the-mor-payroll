-- ロールバック: 店長への給与管理の明示付与(user_payroll_access と判定関数)を取り除き、RLSを元(role = 'payroll' のみ)へ戻す。
-- 順序: 本ファイル → 20261224000200 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261224000300_manager_payroll_access` で履歴を戻す。
-- 注意:
--   - 付与は失われる(付与された店長は給与管理に入れなくなる。店長としての権限・データには影響しない)。付与した利用者のセッションは失効させる。
--   - 監査ログ(manager_payroll_access_granted / _revoked)は削除しない。
--   - アプリも旧版へ戻すこと(新しいアプリは find_payroll_access を前提にする。無い場合は付与なしとして扱えないため、アプリを先に戻す)。
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.user_payroll_access') IS NOT NULL THEN
    UPDATE public.users SET "sessionVersion" = "sessionVersion" + 1 WHERE id IN (SELECT "userId" FROM public.user_payroll_access);
  END IF;
END
$$;
DROP POLICY IF EXISTS tenant_isolation ON public.employee_private_profiles;
CREATE POLICY tenant_isolation ON public.employee_private_profiles FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = employee_private_profiles."companyId" AND u."isActive"
        AND (u.role = 'payroll' OR u."employeeId" = employee_private_profiles."employeeId")
    )
  );
DROP POLICY IF EXISTS tenant_isolation ON public.payroll_line_bank_snapshots;
CREATE POLICY tenant_isolation ON public.payroll_line_bank_snapshots FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = payroll_line_bank_snapshots."companyId" AND u."isActive" AND u.role = 'payroll'
    )
  );
DROP POLICY IF EXISTS payroll_insert ON public.payroll_line_bank_snapshots;
CREATE POLICY payroll_insert ON public.payroll_line_bank_snapshots FOR INSERT TO talmo_app
  WITH CHECK (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = payroll_line_bank_snapshots."companyId" AND u."isActive" AND u.role = 'payroll'
    )
  );
DROP TRIGGER IF EXISTS trg_payroll_access_cleanup ON public.users;
DROP TABLE IF EXISTS public.user_payroll_access;
DROP FUNCTION IF EXISTS app_auth.current_user_payroll_access(text);
DROP FUNCTION IF EXISTS app_auth.find_payroll_access(text, integer);
DROP FUNCTION IF EXISTS app_guard.payroll_access_cleanup();
DROP FUNCTION IF EXISTS app_guard.payroll_access_effects();
DROP FUNCTION IF EXISTS app_guard.payroll_access_no_update();
DROP FUNCTION IF EXISTS app_guard.payroll_access_validate();
COMMIT;

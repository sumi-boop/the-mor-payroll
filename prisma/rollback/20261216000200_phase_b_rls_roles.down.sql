-- Phase B ロールバック(2/2): RLS・法人整合トリガー・認証関数・権限を外す。表とデータは残る(法人IDの列・複合外部キーは baseline の範囲)。
-- 実行: 管理(マイグレーション)ロールで。ローカル使い捨てDBでの試験: tests/talmo/phase-b-migration.test.ts
-- ロール talmo_app / talmo_batch はクラスタ共通なので、ここでは削除しない(不要になったらDB管理者が DROP ROLE)。
-- 実行後は `prisma migrate resolve --rolled-back 20261216000200_phase_b_rls_roles` で履歴を戻す。
-- 注意: これを適用するとRLSによる法人分離が無くなる。アプリの法人条件(repository)だけが残る状態になるため、公開中の環境では実行しない。

DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'users','employees','stores','store_managers','employee_stores','fixed_shifts',
    'shift_periods','shift_preferences','shift_assignments','shift_publications','shift_change_logs',
    'time_events','attendance_corrections','attendance_closes','attendance_records',
    'pay_terms','pay_rules','holiday_dates','monthly_overtime_inputs','deduction_decisions',
    'payroll_runs','payroll_run_lines','payroll_outputs','audit_logs'
  ];
  legacy_tables text[] := ARRAY[
    'users','employees','employee_monthly_deductions','payroll_imports','payroll_records','payroll_snapshots','audit_logs'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', t);
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_company_immutable ON public.%I', t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_same_company_refs ON public.%I', t);
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', t, t || '_company_nonempty');
  END LOOP;
  FOREACH t IN ARRAY legacy_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS legacy_only_outside_tenant ON legacy.%I', t);
    EXECUTE format('ALTER TABLE legacy.%I DISABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

DROP POLICY IF EXISTS tenant_isolation ON public.companies;
ALTER TABLE public.companies DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
DROP TRIGGER IF EXISTS trg_login_unique_public ON public.users;
DROP TRIGGER IF EXISTS trg_login_unique_legacy ON legacy.users;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM talmo_app, talmo_batch;
REVOKE ALL ON ALL TABLES IN SCHEMA legacy FROM talmo_app, talmo_batch;
REVOKE USAGE ON SCHEMA public, legacy FROM talmo_app, talmo_batch;

DROP SCHEMA app_auth CASCADE;   -- enter_tenant / current_company_id / find_user_by_*
DROP SCHEMA app_guard CASCADE;  -- 法人整合トリガー関数
DROP SCHEMA app_private CASCADE; -- 検証鍵

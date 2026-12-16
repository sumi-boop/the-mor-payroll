-- Phase B ロールバック(3/3): talmo_batch 用ポリシーを外し、0200 直後の権限へ戻す。
-- 順序: 本ファイル → 20261216000200 の down → 20261216000100 の down。
-- 実行後は `prisma migrate resolve --rolled-back 20261216000300_phase_b_batch_no_bypass` で履歴を戻す。
-- 注意: 0200 の権限は talmo_batch に BYPASSRLS がある前提だった。NOBYPASSRLS のロールでこのdownを適用すると、talmo_batch は何も読めなくなる。
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users','employees','stores','store_managers','employee_stores','fixed_shifts',
    'shift_periods','shift_preferences','shift_assignments','shift_publications','shift_change_logs',
    'time_events','attendance_corrections','attendance_closes','attendance_records',
    'pay_terms','pay_rules','holiday_dates','monthly_overtime_inputs','deduction_decisions',
    'payroll_runs','payroll_run_lines','payroll_outputs','audit_logs'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_batch ON public.%I', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['users','employees','employee_monthly_deductions','payroll_imports','payroll_records','payroll_snapshots','audit_logs'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS legacy_batch_outside_tenant ON legacy.%I', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS tenant_isolation_batch ON public.companies;
GRANT SELECT, INSERT, UPDATE, DELETE ON public._prisma_migrations, public.companies TO talmo_batch;

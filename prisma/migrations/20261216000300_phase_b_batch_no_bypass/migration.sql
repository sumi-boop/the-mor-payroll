-- TALMO 商用共用基盤 Phase B: talmo_batch を BYPASSRLS なしで運用する(マネージドPostgreSQL対応)
-- 詳細: docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md §5 / docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md
--
-- 背景: Render等のマネージドPostgreSQLの管理ロールは NOSUPERUSER / CREATEROLE / NOBYPASSRLS で、BYPASSRLS を持つロールを作れない。
-- 方針: talmo_batch も NOBYPASSRLS。RLSは「ポリシーが無ければ0行・書込不可」なので、バッチ専用ポリシーを足す。
--   - テナント表: 検証済みの法人コンテキスト(app_auth.enter_tenant_system で入る。証明つき)の中でだけ、その法人の行を読み書きできる。
--     コンテキスト無しの talmo_batch は 0 行・書込不可。法人をまたぐ読み書きは(1トランザクション1法人なので)できない。
--   - companies: コンテキスト内の自法人1行を SELECT のみ。法人の作成・変更は管理(マイグレーション)ロール(テーブル所有者)の責務。
--   - legacy 表: アプリ通常ロールと同じ「法人コンテキストの外でだけ」。旧データの一回限りの移行と運用に使う。
-- 前提: ロールは prisma/ops/roles.sql(または scripts/talmo-managed-bootstrap.ts)で NOBYPASSRLS のまま作成済み。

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
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'talmo_batch') THEN
    RAISE EXCEPTION 'role talmo_batch が未作成です。先に prisma/ops/roles.sql を実行してください';
  END IF;

  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('CREATE POLICY tenant_isolation_batch ON public.%I FOR ALL TO talmo_batch USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id())', t);
  END LOOP;

  FOREACH t IN ARRAY legacy_tables LOOP
    EXECUTE format('CREATE POLICY legacy_batch_outside_tenant ON legacy.%I FOR ALL TO talmo_batch USING (app_auth.current_company_id() IS NULL) WITH CHECK (app_auth.current_company_id() IS NULL)', t);
  END LOOP;
END $$;

CREATE POLICY tenant_isolation_batch ON public.companies FOR SELECT TO talmo_batch USING (id = app_auth.current_company_id());

-- 最小権限: 0200 の「ALL TABLES IN SCHEMA public」付与は migration履歴表にも及ぶため、バッチからは外す(履歴の改ざん・閲覧は管理ロールだけ)
REVOKE ALL ON public._prisma_migrations FROM talmo_batch;
-- 法人の作成・変更・削除はバッチにも許可しない(RLSで書込ポリシーが無いのと二重に権限でも閉じる)
REVOKE INSERT, UPDATE, DELETE ON public.companies FROM talmo_batch;

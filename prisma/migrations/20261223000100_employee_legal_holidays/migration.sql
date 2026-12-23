-- 従業員ごとの法定休日(JST暦日)。店舗は持たない(同じ法人内の全店舗の勤務を本人単位で合算するため)。
-- 取り消しは行の削除。操作の履歴は audit_logs に残す。
CREATE TABLE public.employee_legal_holidays (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL CONSTRAINT employee_legal_holidays_company_nonempty CHECK (length("companyId") > 0),
  "employeeId" TEXT NOT NULL,
  date TEXT NOT NULL CHECK (date ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'),
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT employee_legal_holidays_employee_fkey FOREIGN KEY ("employeeId","companyId") REFERENCES public.employees(id,"companyId") ON UPDATE RESTRICT,
  CONSTRAINT employee_legal_holidays_creator_fkey FOREIGN KEY ("createdById","companyId") REFERENCES public.users(id,"companyId") ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX employee_legal_holidays_company_employee_date_key ON public.employee_legal_holidays ("companyId","employeeId",date);
CREATE INDEX employee_legal_holidays_company_date_idx ON public.employee_legal_holidays ("companyId",date);

-- 月給者の法定休日労働の時給基準(1/100円の整数。例: 1,234.56円 = 123456)。任意で、既存の行は NULL のまま。
-- 月給から推定しない。上限は100万円(100,000,000)。時給者には持たせない。
ALTER TABLE public.pay_terms
  ADD COLUMN "holidayBasisCents" INTEGER,
  ADD CONSTRAINT pay_terms_holiday_basis_cents_check CHECK ("holidayBasisCents" IS NULL OR ("holidayBasisCents" BETWEEN 1 AND 100000000 AND "payType" = 'monthly'));

ALTER TABLE public.employee_legal_holidays ENABLE ROW LEVEL SECURITY;

-- 読み取り: 給与担当 / 本人 / 本人が所属する店舗(主・応援とも)の店長。給与プレビューが読む範囲と同じ
CREATE FUNCTION app_auth.legal_holiday_can_read(p_company text, p_employee text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT p_company IS NOT NULL AND p_employee IS NOT NULL AND p_company = app_auth.current_company_id() AND EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = app_auth.current_user_id() AND u."companyId" = p_company AND u."isActive"
      AND (
        u.role = 'payroll'
        OR u."employeeId" = p_employee
        OR (u.role = 'manager' AND EXISTS (
          SELECT 1 FROM public.employee_stores es
          JOIN public.store_managers m ON m."storeId" = es."storeId" AND m."companyId" = es."companyId"
          WHERE es."companyId" = p_company AND es."employeeId" = p_employee AND m."userId" = u.id
        ))
      )
  )
$$;
-- 書込: 検証済みの給与担当、または本人の「主な所属店舗」の店長だけ(応援先の店長は不可)。追加は在籍中の本人だけ
CREATE FUNCTION app_auth.legal_holiday_can_edit(p_company text, p_employee text, p_require_active boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT p_company IS NOT NULL AND p_employee IS NOT NULL AND p_company = app_auth.current_company_id() AND EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = app_auth.current_user_id() AND u."companyId" = p_company AND u."isActive"
      AND (
        u.role = 'payroll'
        OR (u.role = 'manager' AND EXISTS (
          SELECT 1 FROM public.employee_stores es
          JOIN public.store_managers m ON m."storeId" = es."storeId" AND m."companyId" = es."companyId"
          WHERE es."companyId" = p_company AND es."employeeId" = p_employee AND es.kind = 'primary' AND m."userId" = u.id
        ))
      )
  ) AND (NOT p_require_active OR EXISTS (
    SELECT 1 FROM public.employees e WHERE e.id = p_employee AND e."companyId" = p_company AND e.status = 'active'
  ))
$$;
REVOKE ALL ON FUNCTION app_auth.legal_holiday_can_read(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_auth.legal_holiday_can_edit(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.legal_holiday_can_read(text, text) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_auth.legal_holiday_can_edit(text, text, boolean) TO talmo_app;

CREATE POLICY legal_holiday_select ON public.employee_legal_holidays FOR SELECT TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND app_auth.legal_holiday_can_read("companyId", "employeeId"));
CREATE POLICY legal_holiday_insert ON public.employee_legal_holidays FOR INSERT TO talmo_app
  WITH CHECK ("companyId" = app_auth.current_company_id() AND "createdById" = app_auth.current_user_id()
    AND app_auth.legal_holiday_can_edit("companyId", "employeeId", true));
CREATE POLICY legal_holiday_delete ON public.employee_legal_holidays FOR DELETE TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND app_auth.legal_holiday_can_edit("companyId", "employeeId", false));
CREATE POLICY tenant_isolation_batch ON public.employee_legal_holidays FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.employee_legal_holidays
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();
GRANT SELECT, INSERT, DELETE ON public.employee_legal_holidays TO talmo_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_legal_holidays TO talmo_batch;

CREATE TABLE public.commute_requests (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "effectiveFrom" TEXT NOT NULL CHECK ("effectiveFrom" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  mode TEXT NOT NULL CHECK (mode IN ('daily', 'monthly', 'none')),
  "fromStation" TEXT,
  "toStation" TEXT,
  amount INTEGER NOT NULL CHECK (amount BETWEEN 0 AND 10000000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'canceled', 'superseded')),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decidedAt" TIMESTAMP(3),
  "decidedById" TEXT,
  FOREIGN KEY ("employeeId", "companyId") REFERENCES public.employees(id, "companyId") ON UPDATE RESTRICT,
  FOREIGN KEY ("storeId", "companyId") REFERENCES public.stores(id, "companyId") ON UPDATE RESTRICT,
  FOREIGN KEY ("decidedById", "companyId") REFERENCES public.users(id, "companyId") ON UPDATE RESTRICT,
  CHECK (
    (mode = 'none' AND "fromStation" IS NULL AND "toStation" IS NULL AND amount = 0)
    OR (mode IN ('daily', 'monthly') AND amount > 0
      AND "fromStation" IS NOT NULL AND length(btrim("fromStation")) BETWEEN 1 AND 60
      AND "toStation" IS NOT NULL AND length(btrim("toStation")) BETWEEN 1 AND 60)
  ),
  CHECK (mode <> 'monthly' OR right("effectiveFrom", 2) = '01'),
  CHECK (
    (status = 'pending' AND "decidedAt" IS NULL AND "decidedById" IS NULL)
    OR (status <> 'pending' AND "decidedAt" IS NOT NULL AND "decidedById" IS NOT NULL)
  )
);

CREATE INDEX commute_requests_company_store_status_idx ON public.commute_requests ("companyId", "storeId", status);
CREATE INDEX commute_requests_company_employee_date_idx ON public.commute_requests ("companyId", "employeeId", "effectiveFrom");
CREATE UNIQUE INDEX commute_requests_pending_store_idx
  ON public.commute_requests ("employeeId", "storeId") WHERE status = 'pending';
CREATE UNIQUE INDEX commute_requests_approved_date_idx
  ON public.commute_requests ("employeeId", "storeId", "effectiveFrom") WHERE status = 'approved';

ALTER TABLE public.commute_requests ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION app_auth.commute_access(p_company TEXT, p_employee TEXT, p_store TEXT) RETURNS TEXT
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN u."employeeId" = p_employee AND u.role IN ('employee', 'manager') THEN 'self'
    WHEN u."employeeId" IS DISTINCT FROM p_employee AND (
      u.role = 'payroll' OR (u.role = 'manager' AND EXISTS (
        SELECT 1 FROM public.store_managers m WHERE m."companyId" = p_company
          AND m."userId" = u.id AND m."storeId" = p_store
      ))
    ) THEN 'reviewer'
    WHEN u.role = 'payroll' THEN 'read'
  END
  FROM public.users u
  WHERE u.id = app_auth.current_user_id() AND u."companyId" = p_company AND u."isActive"
    AND p_company = app_auth.current_company_id();
$$;
REVOKE ALL ON FUNCTION app_auth.commute_access(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.commute_access(TEXT, TEXT, TEXT) TO talmo_app;

CREATE POLICY commute_select ON public.commute_requests FOR SELECT TO talmo_app
  USING (app_auth.commute_access("companyId", "employeeId", "storeId") IS NOT NULL);
CREATE POLICY commute_submit ON public.commute_requests FOR INSERT TO talmo_app
  WITH CHECK (status = 'pending' AND app_auth.commute_access("companyId", "employeeId", "storeId") = 'self');
CREATE POLICY commute_decide ON public.commute_requests FOR UPDATE TO talmo_app
  USING (
    (status = 'pending' AND app_auth.commute_access("companyId", "employeeId", "storeId") = 'self')
    OR (status IN ('pending', 'approved') AND app_auth.commute_access("companyId", "employeeId", "storeId") = 'reviewer')
  )
  WITH CHECK (
    (status = 'canceled' AND "decidedById" = app_auth.current_user_id()
      AND app_auth.commute_access("companyId", "employeeId", "storeId") = 'self')
    OR (status IN ('approved', 'rejected', 'superseded')
      AND (status = 'superseded' OR "decidedById" = app_auth.current_user_id())
      AND app_auth.commute_access("companyId", "employeeId", "storeId") = 'reviewer')
  );
CREATE POLICY tenant_isolation_batch ON public.commute_requests FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.commute_requests
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();
GRANT SELECT, INSERT ON public.commute_requests TO talmo_app;
GRANT UPDATE (status, "decidedAt", "decidedById") ON public.commute_requests TO talmo_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.commute_requests TO talmo_batch;

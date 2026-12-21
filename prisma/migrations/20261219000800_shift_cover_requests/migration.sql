CREATE TABLE public.shift_cover_requests (
  id TEXT PRIMARY KEY,
  "companyId" TEXT NOT NULL CONSTRAINT shift_cover_requests_company_nonempty CHECK (length("companyId") > 0),
  "periodId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "assignmentId" TEXT NOT NULL,
  "requesterId" TEXT NOT NULL,
  "volunteerId" TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','pending','approved','rejected','canceled')),
  date TEXT NOT NULL,
  "startAt" TIMESTAMP(3) NOT NULL,
  "endAt" TIMESTAMP(3) NOT NULL,
  "assignmentUpdatedAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT shift_cover_requests_period_fkey FOREIGN KEY ("periodId","companyId") REFERENCES public.shift_periods(id,"companyId") ON UPDATE RESTRICT,
  CONSTRAINT shift_cover_requests_store_fkey FOREIGN KEY ("storeId","companyId") REFERENCES public.stores(id,"companyId") ON UPDATE RESTRICT,
  CONSTRAINT shift_cover_requests_requester_fkey FOREIGN KEY ("requesterId","companyId") REFERENCES public.employees(id,"companyId") ON UPDATE RESTRICT,
  CONSTRAINT shift_cover_requests_volunteer_fkey FOREIGN KEY ("volunteerId","companyId") REFERENCES public.employees(id,"companyId") ON UPDATE RESTRICT,
  CHECK ("endAt" > "startAt"),
  CHECK ("volunteerId" IS NULL OR "volunteerId" <> "requesterId"),
  CHECK (status NOT IN ('pending','approved','rejected') OR "volunteerId" IS NOT NULL)
);
CREATE INDEX shift_cover_requests_company_store_status_idx ON public.shift_cover_requests ("companyId","storeId",status);
CREATE UNIQUE INDEX shift_cover_requests_open_assignment_idx ON public.shift_cover_requests ("assignmentId") WHERE status IN ('open','pending');

ALTER TABLE public.shift_cover_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.shift_cover_requests FOR ALL TO talmo_app
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation_batch ON public.shift_cover_requests FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.shift_cover_requests
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();
GRANT SELECT, INSERT ON public.shift_cover_requests TO talmo_app;
GRANT UPDATE ("status","volunteerId") ON public.shift_cover_requests TO talmo_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.shift_cover_requests TO talmo_batch;

ALTER TABLE public.commute_requests
  ADD CONSTRAINT commute_requests_company_nonempty CHECK (length("companyId") > 0);

ALTER TABLE public.pay_terms DROP COLUMN IF EXISTS "previewPaymentMethod";
ALTER TABLE public.fixed_shifts
  DROP COLUMN IF EXISTS "plannedBreakStartTime", DROP COLUMN IF EXISTS "plannedBreakMinutes";
ALTER TABLE public.shift_assignments
  DROP COLUMN IF EXISTS "plannedBreakStartTime", DROP COLUMN IF EXISTS "plannedBreakMinutes";

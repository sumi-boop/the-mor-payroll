ALTER TABLE public.shift_assignments
  ADD COLUMN "plannedBreakMinutes" INTEGER,
  ADD COLUMN "plannedBreakStartTime" TEXT,
  ADD CONSTRAINT shift_assignments_planned_break_check CHECK (
    ("plannedBreakMinutes" IS NULL OR "plannedBreakMinutes" BETWEEN 0 AND 1439)
    AND ("plannedBreakStartTime" IS NULL OR (
      "plannedBreakMinutes" IS NOT NULL AND "plannedBreakMinutes" > 0
      AND "plannedBreakStartTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    ))
  );

ALTER TABLE public.fixed_shifts
  ADD COLUMN "plannedBreakMinutes" INTEGER,
  ADD COLUMN "plannedBreakStartTime" TEXT,
  ADD CONSTRAINT fixed_shifts_planned_break_check CHECK (
    ("plannedBreakMinutes" IS NULL OR "plannedBreakMinutes" BETWEEN 0 AND 1439)
    AND ("plannedBreakStartTime" IS NULL OR (
      "plannedBreakMinutes" IS NOT NULL AND "plannedBreakMinutes" > 0
      AND "plannedBreakStartTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    ))
  );

ALTER TABLE public.pay_terms
  ADD COLUMN "previewPaymentMethod" TEXT,
  ADD CONSTRAINT pay_terms_preview_payment_method_check CHECK ("previewPaymentMethod" IN ('transfer', 'cash'));

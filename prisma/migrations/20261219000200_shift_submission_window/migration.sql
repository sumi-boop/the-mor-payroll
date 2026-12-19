ALTER TABLE public.shift_periods
  ADD COLUMN "submitOpensAt" TIMESTAMP(3),
  ADD CONSTRAINT shift_periods_submission_window_check CHECK (
    "submitOpensAt" IS NULL OR (
      "submitDeadline" IS NOT NULL AND "submitOpensAt" < "submitDeadline"
    )
  );

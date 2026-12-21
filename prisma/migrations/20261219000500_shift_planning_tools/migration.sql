ALTER TABLE public.stores
  ADD COLUMN "shiftPatterns" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "planningHourlyRate" INTEGER,
  ADD COLUMN "planningDailyBudget" INTEGER,
  ADD CONSTRAINT stores_shift_patterns_check CHECK (jsonb_typeof("shiftPatterns") = 'array'),
  ADD CONSTRAINT stores_planning_hourly_rate_check CHECK ("planningHourlyRate" BETWEEN 0 AND 100000),
  ADD CONSTRAINT stores_planning_daily_budget_check CHECK ("planningDailyBudget" BETWEEN 0 AND 100000000);

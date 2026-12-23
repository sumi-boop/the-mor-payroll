ALTER TABLE public.stores DROP CONSTRAINT IF EXISTS stores_shift_time_step_check,
  DROP COLUMN IF EXISTS "shiftTimeStepMinutes";

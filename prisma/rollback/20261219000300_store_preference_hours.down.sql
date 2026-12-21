ALTER TABLE public.stores DROP CONSTRAINT IF EXISTS stores_preference_hours_check,
  DROP COLUMN IF EXISTS "preferenceHoursMode",
  DROP COLUMN IF EXISTS "preferenceHoursOpen",
  DROP COLUMN IF EXISTS "preferenceHoursClose";

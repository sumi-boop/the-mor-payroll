ALTER TABLE public.shift_preferences DROP COLUMN IF EXISTS "draftSuppressed";
ALTER TABLE public.shift_assignments DROP COLUMN IF EXISTS "fromPreference";

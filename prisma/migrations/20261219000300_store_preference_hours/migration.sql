ALTER TABLE public.stores
  ADD COLUMN "preferenceHoursMode" TEXT,
  ADD COLUMN "preferenceHoursOpen" TEXT,
  ADD COLUMN "preferenceHoursClose" TEXT,
  ADD CONSTRAINT stores_preference_hours_check CHECK (
    ("preferenceHoursMode" IS NULL AND "preferenceHoursOpen" IS NULL AND "preferenceHoursClose" IS NULL)
    OR ("preferenceHoursMode" IS NOT NULL AND "preferenceHoursMode" IN ('within', 'fixed')
      AND "preferenceHoursOpen" IS NOT NULL AND "preferenceHoursClose" IS NOT NULL
      AND "preferenceHoursOpen" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      AND "preferenceHoursClose" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      AND "preferenceHoursOpen" <> "preferenceHoursClose")
  );

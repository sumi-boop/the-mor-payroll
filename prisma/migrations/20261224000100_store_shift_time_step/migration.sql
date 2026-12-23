-- 勤務時間の刻み(分)。null=未設定で、既存の店舗・既存の勤務は何も変えない。
ALTER TABLE public.stores
  ADD COLUMN "shiftTimeStepMinutes" INTEGER,
  ADD CONSTRAINT stores_shift_time_step_check CHECK ("shiftTimeStepMinutes" IS NULL OR "shiftTimeStepMinutes" IN (5, 10, 15, 30));

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'attendance_corrections' AND column_name = 'shiftSlotId'
  ) THEN
    ALTER TABLE public.attendance_corrections
      ADD CONSTRAINT attendance_corrections_no_saved_slot_edits CHECK ("shiftSlotId" IS NULL);
    ALTER TABLE public.attendance_corrections DROP COLUMN "shiftSlotId", DROP COLUMN "slotEdits";
  END IF;
END $$;

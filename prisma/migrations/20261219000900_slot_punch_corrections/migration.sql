ALTER TABLE public.attendance_corrections
  ADD COLUMN "shiftSlotId" TEXT,
  ADD COLUMN "slotEdits" JSONB,
  ADD CONSTRAINT attendance_corrections_slot_edits_check CHECK (
    ("shiftSlotId" IS NULL AND "slotEdits" IS NULL)
    OR ("shiftSlotId" IS NOT NULL AND "slotEdits" IS NOT NULL
      AND jsonb_typeof("slotEdits") = 'object'
      AND "proposedClockIn" IS NULL AND "proposedClockOut" IS NULL AND "proposedBreakMinutes" IS NULL)
  );

CREATE INDEX attendance_corrections_slot_pending_idx
  ON public.attendance_corrections ("companyId","employeeId","storeId","workDate","shiftSlotId")
  WHERE status = 'pending';

ALTER TABLE public.shift_assignments
  ADD COLUMN "slot" INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT shift_assignments_slot_check CHECK ("slot" BETWEEN 1 AND 24);

CREATE UNIQUE INDEX shift_assignments_period_employee_date_slot_key
  ON public.shift_assignments ("periodId", "employeeId", date, "slot");
DROP INDEX public."shift_assignments_periodId_employeeId_date_key";

ALTER TABLE public.attendance_records ADD COLUMN "offDutyJson" TEXT;

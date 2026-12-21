-- 複数枠が残っている環境ではユニーク制約が失敗し、削除へ進まない。
BEGIN;
CREATE UNIQUE INDEX "shift_assignments_periodId_employeeId_date_key"
  ON public.shift_assignments ("periodId", "employeeId", date);
DROP INDEX public.shift_assignments_period_employee_date_slot_key;
ALTER TABLE public.shift_assignments DROP COLUMN "slot";
ALTER TABLE public.attendance_records DROP COLUMN "offDutyJson";
COMMIT;

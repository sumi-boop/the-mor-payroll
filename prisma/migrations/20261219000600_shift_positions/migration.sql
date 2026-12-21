ALTER TABLE public.stores
  ADD COLUMN "positionStaffing" JSONB NOT NULL DEFAULT '[]',
  ADD CONSTRAINT stores_position_staffing_check CHECK (jsonb_typeof("positionStaffing") = 'array');

ALTER TABLE public.shift_assignments
  ADD COLUMN "position" TEXT,
  ADD CONSTRAINT shift_assignments_position_check CHECK (length("position") BETWEEN 1 AND 24);

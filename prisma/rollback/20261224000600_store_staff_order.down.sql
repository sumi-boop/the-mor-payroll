ALTER TABLE public.stores DROP CONSTRAINT IF EXISTS stores_staff_order_check,
  DROP COLUMN IF EXISTS "staffOrder",
  DROP COLUMN IF EXISTS "staffOrderVersion";

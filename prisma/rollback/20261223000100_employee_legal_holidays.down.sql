-- 既存の指定・休日労働の時給基準を破棄しない。値が残っている場合は止める。
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.employee_legal_holidays') IS NOT NULL THEN
    LOCK TABLE public.employee_legal_holidays IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.employee_legal_holidays) THEN
      RAISE EXCEPTION '従業員ごとの法定休日の指定が残っています';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pay_terms' AND column_name = 'holidayBasisCents') THEN
    LOCK TABLE public.pay_terms IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.pay_terms WHERE "holidayBasisCents" IS NOT NULL) THEN
      RAISE EXCEPTION '月給者の休日労働の時給基準が残っています';
    END IF;
  END IF;
END
$$;
DROP TABLE IF EXISTS public.employee_legal_holidays;
DROP FUNCTION IF EXISTS app_auth.legal_holiday_can_read(text, text);
DROP FUNCTION IF EXISTS app_auth.legal_holiday_can_edit(text, text, boolean);
ALTER TABLE public.pay_terms DROP CONSTRAINT IF EXISTS pay_terms_holiday_basis_cents_check;
ALTER TABLE public.pay_terms DROP COLUMN IF EXISTS "holidayBasisCents";
COMMIT;

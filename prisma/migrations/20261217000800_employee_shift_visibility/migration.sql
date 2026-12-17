-- TALMO: 従業員向けシフト公開範囲(店舗ごとのポリシー)
-- 詳細: docs/TALMO_MVP.md「従業員向けチームシフト」
--
-- stores."employeeShiftVisibility" = その店舗の「公開済みシフト」を、所属・応援の従業員へどこまで見せるか。
--   own_only    : 自分の公開済みシフトだけ(既定。他人の情報も人数も見せない)
--   counts_only : 日ごとの出勤人数だけ(他人の氏名・勤務時刻は見せない)+自分のシフト
--   team_names  : 同じ店舗の公開済みシフトの従業員名と勤務時刻 + 自分のシフト
-- 既存の店舗はすべて own_only(安全側)で始まる。値の範囲はDBの CHECK 制約でも強制する。
--
-- 変更できる人(DBでも強制。アプリ通常ロール talmo_app で変更するとき):
--   検証済みの利用者が、同じ法人の有効な「給与担当」か、その店舗の「店長(store_managers)」であること。
--   従業員や、担当外の店長は、直接SQLでも変更できない。
--   マイグレーション/バッチ/管理ロール(talmo_app 以外)には適用しない(初期投入・移行用)。
-- 追加のみ。既存の行・RLS・権限は変更しない(stores には既に法人RLSと talmo_app の UPDATE 権限がある)。

ALTER TABLE "stores" ADD COLUMN "employeeShiftVisibility" TEXT NOT NULL DEFAULT 'own_only';
ALTER TABLE "stores" ADD CONSTRAINT "stores_employee_shift_visibility_check"
  CHECK ("employeeShiftVisibility" IN ('own_only', 'counts_only', 'team_names'));

CREATE FUNCTION app_guard.store_shift_visibility_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."employeeShiftVisibility" IS DISTINCT FROM OLD."employeeShiftVisibility" AND current_user = 'talmo_app' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = OLD."companyId" AND u."isActive"
        AND (
          u.role = 'payroll'
          OR (u.role = 'manager' AND EXISTS (
            SELECT 1 FROM public.store_managers m
            WHERE m."userId" = u.id AND m."storeId" = OLD.id AND m."companyId" = OLD."companyId"
          ))
        )
    ) THEN
      RAISE EXCEPTION 'not allowed to change employee shift visibility' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.store_shift_visibility_guard() FROM PUBLIC;
CREATE TRIGGER trg_store_shift_visibility BEFORE UPDATE OF "employeeShiftVisibility" ON public.stores
  FOR EACH ROW EXECUTE FUNCTION app_guard.store_shift_visibility_guard();

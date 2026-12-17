-- ロールバック: 従業員向けシフト公開範囲(stores."employeeShiftVisibility")と変更権限のトリガーを取り除く。
-- 順序: 本ファイル → 20261217000700 の down → 20261217000600 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000800_employee_shift_visibility` で履歴を戻す。
-- 注意: 店舗ごとの公開範囲の設定は失われる。戻した後のアプリ(旧版)は、従来どおり自分の公開済みシフトだけを表示する。
--       監査ログに残した変更履歴(store_shift_visibility_change)は削除しない。
DROP TRIGGER IF EXISTS trg_store_shift_visibility ON public.stores;
DROP FUNCTION IF EXISTS app_guard.store_shift_visibility_guard();
ALTER TABLE public.stores DROP CONSTRAINT IF EXISTS stores_employee_shift_visibility_check;
ALTER TABLE public.stores DROP COLUMN IF EXISTS "employeeShiftVisibility";

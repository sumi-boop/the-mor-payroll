-- ロールバック: 曜日・時間帯別の必要人数(store_staffing_requirements)を取り除く。
-- 順序: 本ファイル → 20261216000400 の down → 0300 → 0200 → 0100 の down(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000100_weekday_time_staffing_requirements` で履歴を戻す。
-- 注意: 表のデータ(曜日・時間帯の設定)は失われる。店舗単位の stores."requiredHeadcount" は残るので、旧画面の不足判定には戻れる。
-- 本番での実行前にはバックアップが必要(down SQL は構造のみを戻す)。
DROP TABLE IF EXISTS public.store_staffing_requirements;
DROP FUNCTION IF EXISTS app_guard.forbid_overlapping_staffing();

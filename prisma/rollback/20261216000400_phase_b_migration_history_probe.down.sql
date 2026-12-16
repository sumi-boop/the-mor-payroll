-- Phase B ロールバック(4/4): migration履歴プローブ関数を外す。順序: 本ファイル → 0300 → 0200 → 0100 の down。
-- 実行後は `prisma migrate resolve --rolled-back 20261216000400_phase_b_migration_history_probe` で履歴を戻す。
DROP FUNCTION IF EXISTS app_auth.migration_history();

-- ロールバック: 確定版の振込先の暗号化スナップショット(payroll_line_bank_snapshots)と関連の列・トリガーを取り除く。
-- 順序: 本ファイル → 20261217000300 の down → 20261217000200 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261217000400_payroll_bank_snapshot` で履歴を戻す。
-- 注意: 新方式(bankSnapshotVersion=1)で確定した版の振込先は、このスナップショットにしか無い(明細の bankInfo は NULL)。
--       実行すると、それらの版の振込先は失われ、振込一覧CSVを再出力できなくなる。実行前にバックアップと、再出力が不要であることの確認が必要。
--       暗号鍵(TALMO_PII_ENCRYPTION_KEY_Vn)は別途安全に保管したまま消さないこと。
DROP TABLE IF EXISTS public.payroll_line_bank_snapshots;
DROP TRIGGER IF EXISTS trg_payroll_run_bank_guard ON public.payroll_runs;
DROP TRIGGER IF EXISTS trg_payroll_line_bank_guard ON public.payroll_run_lines;
DROP FUNCTION IF EXISTS app_guard.bank_snapshot_guard();
DROP FUNCTION IF EXISTS app_guard.payroll_run_bank_guard();
DROP FUNCTION IF EXISTS app_guard.payroll_line_bank_guard();
DROP INDEX IF EXISTS public."payroll_run_lines_id_companyId_runId_employeeId_key";
ALTER TABLE public.payroll_run_lines DROP CONSTRAINT IF EXISTS payroll_run_lines_bank_profile_version_check;
ALTER TABLE public.payroll_run_lines DROP COLUMN IF EXISTS "bankProfileVersion";
ALTER TABLE public.payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_bank_snapshot_version_check;
ALTER TABLE public.payroll_runs DROP COLUMN IF EXISTS "bankSnapshotVersion";

-- TALMO: 確定版の振込先を「本人の暗号化口座(employee_private_profiles)」から給与確定時に暗号化スナップショット化する
-- 詳細: docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md「振込口座の一本化(確定版スナップショット)」
--
-- 追加のみ(既存の列・データは変更しない。既存の確定版は bankSnapshotVersion=0 のまま、旧方式の読み取り互換として残る)。
--   - payroll_line_bank_snapshots: 明細ごとの暗号化スナップショット。平文の口座番号・名義は保存しない
--       * 暗号文: v1.<nonce>.<tag>.<ciphertext>(AES-256-GCM。AAD に companyId / employeeId / runLineId / 鍵版を含む。アプリ層 pii.ts)
--       * (runLineId, companyId, runId, employeeId) → payroll_run_lines の複合外部キー。(employeeId, companyId) → employees の複合外部キー
--       * 1明細1件(runLineId 一意)。追記のみ: UPDATE はトリガーで拒否、アプリに UPDATE / DELETE 権限なし
--       * 作成できるのは「新方式(bankSnapshotVersion=1)の下書きの版」だけ。確定後・旧方式の版には追加できない
--       * RLS(talmo_app): 同法人の給与担当(検証済み利用者)だけが読み書きできる。店長・従業員は自法人でも0行。talmo_batch には権限もポリシーもない
--   - payroll_runs.bankSnapshotVersion: 0=旧方式(明細へ Employee.bankInfo の写し) / 1=暗号化スナップショット。0→1(下書きのみ)以外の変更をDBが拒否
--       * 1の版は、振込対象(payableDelta>0)の明細すべてにスナップショットがない限り、確定(draft→finalized)できない(DBが拒否)
--       * 0の版は確定できない(新規の確定版は暗号化口座だけを原本にする)。既存の確定済みの版には影響しない
--   - payroll_run_lines.bankProfileVersion: 根拠にした本人口座情報の版(非機微)。確定前の再計算との照合(口座変更の検出)に使う
--   - 1の版の明細は、平文の bankInfo を保存できない(DBが拒否)

-- AlterTable
ALTER TABLE "payroll_runs" ADD COLUMN "bankSnapshotVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_bank_snapshot_version_check" CHECK ("bankSnapshotVersion" IN (0, 1));

-- AlterTable
ALTER TABLE "payroll_run_lines" ADD COLUMN "bankProfileVersion" INTEGER;
ALTER TABLE "payroll_run_lines" ADD CONSTRAINT "payroll_run_lines_bank_profile_version_check" CHECK ("bankProfileVersion" IS NULL OR "bankProfileVersion" >= 1);

-- CreateIndex
CREATE UNIQUE INDEX "payroll_run_lines_id_companyId_runId_employeeId_key" ON "payroll_run_lines"("id", "companyId", "runId", "employeeId");

-- CreateTable
CREATE TABLE "payroll_line_bank_snapshots" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "runLineId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "encryptedPayload" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "sourceProfileVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payroll_line_bank_snapshots_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payroll_line_bank_snapshots_key_version_check" CHECK ("keyVersion" >= 1),
    CONSTRAINT "payroll_line_bank_snapshots_source_version_check" CHECK ("sourceProfileVersion" >= 1),
    -- 暗号文の形式。平文のJSONなどを保存させない
    CONSTRAINT "payroll_line_bank_snapshots_payload_format_check" CHECK (
      length("encryptedPayload") BETWEEN 40 AND 20000
      AND "encryptedPayload" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$'
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "payroll_line_bank_snapshots_runLineId_key" ON "payroll_line_bank_snapshots"("runLineId");
CREATE UNIQUE INDEX "payroll_line_bank_snapshots_runLineId_companyId_runId_emplo_key" ON "payroll_line_bank_snapshots"("runLineId", "companyId", "runId", "employeeId");
CREATE INDEX "payroll_line_bank_snapshots_companyId_runId_idx" ON "payroll_line_bank_snapshots"("companyId", "runId");
CREATE INDEX "payroll_line_bank_snapshots_employeeId_companyId_idx" ON "payroll_line_bank_snapshots"("employeeId", "companyId");

-- AddForeignKey
ALTER TABLE "payroll_line_bank_snapshots" ADD CONSTRAINT "payroll_line_bank_snapshots_runLineId_companyId_runId_empl_fkey" FOREIGN KEY ("runLineId", "companyId", "runId", "employeeId") REFERENCES "payroll_run_lines"("id", "companyId", "runId", "employeeId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "payroll_line_bank_snapshots" ADD CONSTRAINT "payroll_line_bank_snapshots_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- 法人整合・不変条件
-- ---------------------------------------------------------------------
ALTER TABLE public.payroll_line_bank_snapshots ADD CONSTRAINT payroll_line_bank_snapshots_company_nonempty CHECK (length("companyId") > 0);
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.payroll_line_bank_snapshots
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();

-- 追記のみ: 作成できるのは新方式の下書きの版だけ。作成後の更新は(所有者を含め)一切できない
CREATE FUNCTION app_guard.bank_snapshot_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  r record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'bank snapshots are immutable' USING ERRCODE = '23514';
  END IF;
  SELECT status, "bankSnapshotVersion" INTO r FROM public.payroll_runs WHERE id = NEW."runId" AND "companyId" = NEW."companyId";
  IF NOT FOUND OR r."bankSnapshotVersion" < 1 OR r.status <> 'draft' THEN
    RAISE EXCEPTION 'bank snapshots can only be added to a draft run that uses snapshots' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.bank_snapshot_guard() FROM PUBLIC;
CREATE TRIGGER trg_bank_snapshot_guard BEFORE INSERT OR UPDATE ON public.payroll_line_bank_snapshots
  FOR EACH ROW EXECUTE FUNCTION app_guard.bank_snapshot_guard();

-- 給与期間: 保存方式は 0→1(下書きのみ)以外に変えられない。1の版は、振込対象の明細すべてにスナップショットがなければ確定できない。0の版は確定できない
CREATE FUNCTION app_guard.payroll_run_bank_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."bankSnapshotVersion" IS DISTINCT FROM OLD."bankSnapshotVersion" THEN
    IF NOT (OLD.status = 'draft' AND OLD."bankSnapshotVersion" = 0 AND NEW."bankSnapshotVersion" = 1 AND NEW.status = 'draft') THEN
      RAISE EXCEPTION 'bank snapshot version can only move from 0 to 1 on a draft run' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM public.payroll_run_lines WHERE "runId" = NEW.id AND "bankInfo" IS NOT NULL) THEN
      RAISE EXCEPTION 'draft lines still hold a plaintext bank value; recompute the draft first' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.status = 'finalized' AND OLD.status IS DISTINCT FROM 'finalized' THEN
    IF NEW."bankSnapshotVersion" < 1 THEN
      RAISE EXCEPTION 'a run must use encrypted bank snapshots to be finalized' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.payroll_run_lines l
      WHERE l."runId" = NEW.id AND l."companyId" = NEW."companyId" AND (l."payableDelta" > 0 OR l."bankProfileVersion" IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM public.payroll_line_bank_snapshots s WHERE s."runLineId" = l.id AND s."companyId" = l."companyId")
    ) THEN
      RAISE EXCEPTION 'every transferable line needs an encrypted bank snapshot before finalizing' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.payroll_run_bank_guard() FROM PUBLIC;
CREATE TRIGGER trg_payroll_run_bank_guard BEFORE UPDATE ON public.payroll_runs
  FOR EACH ROW EXECUTE FUNCTION app_guard.payroll_run_bank_guard();

-- 明細: 新方式の版には平文の振込先(bankInfo)を保存できない
CREATE FUNCTION app_guard.payroll_line_bank_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."bankInfo" IS NOT NULL AND EXISTS (SELECT 1 FROM public.payroll_runs WHERE id = NEW."runId" AND "bankSnapshotVersion" >= 1) THEN
    RAISE EXCEPTION 'plaintext bank info cannot be stored on a snapshot-based run' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.payroll_line_bank_guard() FROM PUBLIC;
CREATE TRIGGER trg_payroll_line_bank_guard BEFORE INSERT OR UPDATE ON public.payroll_run_lines
  FOR EACH ROW EXECUTE FUNCTION app_guard.payroll_line_bank_guard();

-- ---------------------------------------------------------------------
-- RLS と権限
-- 読む・書く: 検証済みの利用者(app_auth.current_user_id())が同法人の有効な給与担当(role = 'payroll')のときだけ。
-- 店長・従業員は自法人でも0行(アプリ層の権限判定が崩れても、DBが口座情報の暗号文を返さない)。UPDATE / DELETE のポリシーと権限はない。
-- ---------------------------------------------------------------------
ALTER TABLE public.payroll_line_bank_snapshots ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.payroll_line_bank_snapshots FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = payroll_line_bank_snapshots."companyId" AND u."isActive" AND u.role = 'payroll'
    )
  );
CREATE POLICY payroll_insert ON public.payroll_line_bank_snapshots FOR INSERT TO talmo_app
  WITH CHECK (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = payroll_line_bank_snapshots."companyId" AND u."isActive" AND u.role = 'payroll'
    )
  );

REVOKE ALL ON public.payroll_line_bank_snapshots FROM PUBLIC;
GRANT SELECT, INSERT ON public.payroll_line_bank_snapshots TO talmo_app; -- UPDATE / DELETE なし。talmo_batch には何も付けない

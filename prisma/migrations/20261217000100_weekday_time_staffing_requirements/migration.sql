-- TALMO: 店舗ごとの曜日・時間帯別の必要人数(store_staffing_requirements)
-- 詳細: docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md「曜日・時間帯別の必要人数」
--
-- 追加のみ(既存の表・データは変更しない)。Phase B の方針を維持する:
--   - companyId 必須(空文字不可・作成後に変更不可)
--   - 店舗への複合外部キー (storeId, companyId) → stores(id, companyId)。別法人の店舗は指せない
--   - RLS: 検証済みの法人コンテキストと companyId が一致する行だけ見える・書ける(talmo_app / talmo_batch)
--   - 同一店舗の時間帯の重複は、日またぎで翌日に食い込む分も含めてDBが拒否する(トリガー)
-- 既存の stores."requiredHeadcount" は移行互換用に残す。曜日・時間帯の設定が1件でもあれば、画面・不足判定はそちらを優先する。

-- CreateTable
CREATE TABLE "store_staffing_requirements" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "weekday" INTEGER NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "headcount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "store_staffing_requirements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "store_staffing_requirements_weekday_check" CHECK ("weekday" BETWEEN 0 AND 6),
    CONSTRAINT "store_staffing_requirements_headcount_check" CHECK ("headcount" BETWEEN 1 AND 99),
    CONSTRAINT "store_staffing_requirements_time_check" CHECK (
      "startTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "endTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    )
);

-- CreateIndex
CREATE INDEX "store_staffing_requirements_companyId_storeId_weekday_idx" ON "store_staffing_requirements"("companyId", "storeId", "weekday");

-- CreateIndex
CREATE UNIQUE INDEX "store_staffing_requirements_storeId_weekday_startTime_key" ON "store_staffing_requirements"("storeId", "weekday", "startTime");

-- AddForeignKey
ALTER TABLE "store_staffing_requirements" ADD CONSTRAINT "store_staffing_requirements_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- 法人整合(0200 と同じ方針)
-- ---------------------------------------------------------------------
ALTER TABLE public.store_staffing_requirements ADD CONSTRAINT store_staffing_requirements_company_nonempty CHECK (length("companyId") > 0);
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.store_staffing_requirements
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();

-- 同一店舗の時間帯の重複禁止。1週間(日曜0:00起点・10080分)の時間軸で比べる。
-- 終了が開始以前なら翌日まで(開始=終了は24時間)。日曜をまたぐ分は週の先頭へ折り返して比べる(k = -1, 0, +1 週)。
-- 同じ店舗への同時書込は、店舗単位のアドバイザリロックで直列化する(トランザクション終了まで)。
-- 呼び出し側の権限(RLS)のまま実行する(SECURITY INVOKER)。自法人・同一店舗の行だけを比べるので、別法人の行は関係しない。
CREATE FUNCTION app_guard.forbid_overlapping_staffing() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  a_from int; a_to int; b_from int; b_to int; k int; r record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('staffing:' || NEW."companyId" || ':' || NEW."storeId", 0));
  a_from := NEW."weekday" * 1440 + (split_part(NEW."startTime", ':', 1)::int * 60 + split_part(NEW."startTime", ':', 2)::int);
  a_to := NEW."weekday" * 1440 + (split_part(NEW."endTime", ':', 1)::int * 60 + split_part(NEW."endTime", ':', 2)::int);
  IF a_to <= a_from THEN a_to := a_to + 1440; END IF;
  FOR r IN
    SELECT "weekday", "startTime", "endTime" FROM public.store_staffing_requirements
    WHERE "companyId" = NEW."companyId" AND "storeId" = NEW."storeId" AND "id" <> NEW."id"
  LOOP
    b_from := r."weekday" * 1440 + (split_part(r."startTime", ':', 1)::int * 60 + split_part(r."startTime", ':', 2)::int);
    b_to := r."weekday" * 1440 + (split_part(r."endTime", ':', 1)::int * 60 + split_part(r."endTime", ':', 2)::int);
    IF b_to <= b_from THEN b_to := b_to + 1440; END IF;
    FOR k IN -1..1 LOOP
      IF a_from < b_to + k * 10080 AND b_from + k * 10080 < a_to THEN
        RAISE EXCEPTION 'overlapping staffing requirement on store' USING ERRCODE = '23P01';
      END IF;
    END LOOP;
  END LOOP;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.forbid_overlapping_staffing() FROM PUBLIC;
CREATE TRIGGER trg_no_overlap BEFORE INSERT OR UPDATE ON public.store_staffing_requirements
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_overlapping_staffing();

-- ---------------------------------------------------------------------
-- RLS と権限
-- ---------------------------------------------------------------------
ALTER TABLE public.store_staffing_requirements ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.store_staffing_requirements FOR ALL TO talmo_app
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation_batch ON public.store_staffing_requirements FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());

REVOKE ALL ON public.store_staffing_requirements FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.store_staffing_requirements TO talmo_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.store_staffing_requirements TO talmo_batch;

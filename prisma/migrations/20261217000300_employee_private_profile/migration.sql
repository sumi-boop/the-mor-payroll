-- TALMO: 従業員本人の個人情報・振込口座・年末調整基礎情報(employee_private_profiles)
-- 詳細: docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md「本人情報・振込口座」
--
-- 追加のみ(既存の表・データは変更しない。既存の employees.bankInfo / address は移行しない)。
-- 個人情報(氏名・住所・電話・メール・口座など)は encryptedPayload に AES-256-GCM で暗号化した1つの文字列としてだけ保存する。
-- 検索用の平文列は持たない。入力完了状況は、機微性のない bitset(completeness)だけを平文で持つ。
--   - companyId 必須(空文字不可・作成後に変更不可)。employeeId も作成後に変更不可
--   - (employeeId, companyId) → employees(id, companyId) の複合外部キー。別法人の従業員は指せない
--   - 1従業員1件(employeeId 一意)
--   - version は更新ごとにちょうど+1(楽観ロックをDBでも強制)
--   - RLS(talmo_app): 法人一致に加え、読めるのは「本人」と「給与担当」、書けるのは「本人」だけ。DELETE 権限なし
--   - talmo_batch には権限もポリシーも与えない(バッチは個人情報に触れない)

-- ---------------------------------------------------------------------
-- 検証済みの利用者コンテキスト(app.user_proof / app_auth.current_user_id())
-- app.user_id は set_config で誰でも書けるため、それだけでは信用しない(同一法人内で別の給与担当IDに偽れてしまう)。
-- enter_tenant だけが、DB内の秘密鍵で「法人ID と 利用者ID の両方」に結び付けた証明 app.user_proof を設定する。
-- current_user_id() は、法人コンテキストが検証済みで、証明が合い、利用者が同法人の有効な利用者であるときだけ利用者IDを返す。
-- 本人情報のRLSは current_setting('app.user_id') を直接使わず、この関数だけを使う。
--   - user_proof()      : 証明の生成。誰にも EXECUTE させない(SECURITY DEFINER の関数内からだけ呼ばれる)
--   - current_user_id() : RLS評価のため talmo_app だけに EXECUTE(talmo_batch の個人情報ポリシーは無い)
--   - enter_tenant       : 利用者の証明を設定。同一トランザクション内で利用者・法人を切り替えられない
--   - enter_tenant_system: 利用者なし(app.user_id / app.user_proof を空にする)。利用者コンテキストの後には入れない
-- すべて SECURITY DEFINER + search_path 固定 + PUBLIC の EXECUTE 剥奪。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.user_proof(p_company text, p_user text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT encode(sha256(convert_to('user-v1:' || secret || ':' || length(p_company)::text || ':' || p_company || ':' || p_user, 'UTF8')), 'hex') FROM app_private.tenant_secret $$;
REVOKE ALL ON FUNCTION app_auth.user_proof(text, text) FROM PUBLIC;

CREATE FUNCTION app_auth.current_user_id() RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := nullif(current_setting('app.user_id', true), '');
  p text := current_setting('app.user_proof', true);
BEGIN
  IF c IS NULL OR u IS NULL OR p IS NULL OR p <> app_auth.user_proof(c, u) THEN
    RETURN NULL; -- 未設定・偽造・system コンテキストは「利用者なし」
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = u AND "companyId" = c AND "isActive") THEN
    RETURN NULL; -- 無効化された・別法人の利用者
  END IF;
  RETURN u;
END
$$;
REVOKE ALL ON FUNCTION app_auth.current_user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.current_user_id() TO talmo_app;

CREATE OR REPLACE FUNCTION app_auth.enter_tenant(p_company_id text, p_user_id text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  cur text;
BEGIN
  IF p_company_id IS NULL OR p_company_id = '' OR p_user_id IS NULL OR p_user_id = '' THEN
    RAISE EXCEPTION 'tenant and user are required' USING ERRCODE = '42501';
  END IF;
  cur := app_auth.current_company_id();
  IF cur IS NOT NULL AND cur <> p_company_id THEN
    RAISE EXCEPTION 'tenant switch inside a transaction is not allowed' USING ERRCODE = '42501';
  END IF;
  IF cur IS NOT NULL AND app_auth.current_user_id() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'user switch inside a transaction is not allowed' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.companies WHERE id = p_company_id) THEN
    RAISE EXCEPTION 'unknown tenant' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users WHERE id = p_user_id AND "companyId" = p_company_id AND "isActive"
  ) THEN
    RAISE EXCEPTION 'user does not belong to tenant' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.company_id', p_company_id, true);
  PERFORM set_config('app.user_id', p_user_id, true);
  PERFORM set_config('app.tenant_proof', app_auth.tenant_proof(p_company_id), true);
  PERFORM set_config('app.user_proof', app_auth.user_proof(p_company_id, p_user_id), true);
  RETURN p_company_id;
END
$$;

CREATE OR REPLACE FUNCTION app_auth.enter_tenant_system(p_company_id text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  cur text;
BEGIN
  IF p_company_id IS NULL OR p_company_id = '' THEN
    RAISE EXCEPTION 'tenant is required' USING ERRCODE = '42501';
  END IF;
  cur := app_auth.current_company_id();
  IF cur IS NOT NULL AND cur <> p_company_id THEN
    RAISE EXCEPTION 'tenant switch inside a transaction is not allowed' USING ERRCODE = '42501';
  END IF;
  IF app_auth.current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'system context cannot follow a user context in a transaction' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.companies WHERE id = p_company_id) THEN
    RAISE EXCEPTION 'unknown tenant' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.company_id', p_company_id, true);
  PERFORM set_config('app.user_id', '', true);
  PERFORM set_config('app.user_proof', '', true);
  PERFORM set_config('app.tenant_proof', app_auth.tenant_proof(p_company_id), true);
  RETURN p_company_id;
END
$$;
-- CREATE OR REPLACE は既存の権限(PUBLIC剥奪・enter_tenant は app/batch、enter_tenant_system は batch のみ)を保つ。念のため明示する
REVOKE ALL ON FUNCTION app_auth.enter_tenant(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_auth.enter_tenant_system(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_auth.enter_tenant_system(text) FROM talmo_app;

-- CreateTable
CREATE TABLE "employee_private_profiles" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "encryptedPayload" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "completeness" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_private_profiles_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "employee_private_profiles_key_version_check" CHECK ("keyVersion" >= 1),
    CONSTRAINT "employee_private_profiles_version_check" CHECK ("version" >= 1),
    CONSTRAINT "employee_private_profiles_completeness_check" CHECK ("completeness" BETWEEN 0 AND 31),
    -- 暗号文の形式: v1.<nonce>.<tag>.<ciphertext>(base64url)。平文のJSONなどを保存させない
    CONSTRAINT "employee_private_profiles_payload_format_check" CHECK (
      length("encryptedPayload") BETWEEN 40 AND 20000
      AND "encryptedPayload" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$'
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "employee_private_profiles_employeeId_key" ON "employee_private_profiles"("employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "employee_private_profiles_employeeId_companyId_key" ON "employee_private_profiles"("employeeId", "companyId");

-- CreateIndex
CREATE INDEX "employee_private_profiles_companyId_idx" ON "employee_private_profiles"("companyId");

-- AddForeignKey
ALTER TABLE "employee_private_profiles" ADD CONSTRAINT "employee_private_profiles_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- 法人整合・不変条件
-- ---------------------------------------------------------------------
ALTER TABLE public.employee_private_profiles ADD CONSTRAINT employee_private_profiles_company_nonempty CHECK (length("companyId") > 0);
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.employee_private_profiles
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();

CREATE FUNCTION app_guard.private_profile_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."employeeId" IS DISTINCT FROM OLD."employeeId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'private profile identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'private profile version must increase by exactly 1' USING ERRCODE = '23514';
  END IF;
  IF NEW."keyVersion" < OLD."keyVersion" THEN
    RAISE EXCEPTION 'private profile key version must not move backwards' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.private_profile_guard() FROM PUBLIC;
CREATE TRIGGER trg_private_profile_guard BEFORE UPDATE ON public.employee_private_profiles
  FOR EACH ROW EXECUTE FUNCTION app_guard.private_profile_guard();

-- ---------------------------------------------------------------------
-- RLS と権限
-- 他の表と違い、法人一致だけでは足りない。アプリは検証済みの利用者(app.user_id: enter_tenant が設定)について、
--   読む: 本人(利用者の employeeId = 行の employeeId)か、同じ法人の給与担当(role = 'payroll')
--   書く: 本人だけ(給与担当も他人の行は書けない)
-- 店長・他の従業員は、自法人であっても0行(アプリ層の権限判定が崩れても、DBが個人情報を返さない)。
-- ---------------------------------------------------------------------
ALTER TABLE public.employee_private_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.employee_private_profiles FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = employee_private_profiles."companyId" AND u."isActive"
        AND (u.role = 'payroll' OR u."employeeId" = employee_private_profiles."employeeId")
    )
  );
CREATE POLICY self_insert ON public.employee_private_profiles FOR INSERT TO talmo_app
  WITH CHECK (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = employee_private_profiles."companyId" AND u."isActive"
        AND u."employeeId" = employee_private_profiles."employeeId"
    )
  );
CREATE POLICY self_update ON public.employee_private_profiles FOR UPDATE TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = employee_private_profiles."companyId" AND u."isActive"
        AND u."employeeId" = employee_private_profiles."employeeId"
    )
  )
  WITH CHECK (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = app_auth.current_user_id() AND u."companyId" = employee_private_profiles."companyId" AND u."isActive"
        AND u."employeeId" = employee_private_profiles."employeeId"
    )
  );

REVOKE ALL ON public.employee_private_profiles FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.employee_private_profiles TO talmo_app; -- DELETE なし。talmo_batch には何も付けない

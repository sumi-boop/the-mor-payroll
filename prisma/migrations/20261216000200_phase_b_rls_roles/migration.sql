-- TALMO 商用共用基盤 Phase B: RLS・ロール権限・親子の法人整合トリガー
-- 詳細: docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md
--
-- 前提: ロール talmo_app / talmo_batch は DB管理者が prisma/ops/roles.sql(scripts/talmo-db-bootstrap.ts)で先に作成する。
--       このmigrationはロールを作らない(マイグレーション用ロールにCREATEROLE/BYPASSRLSを要求しないため)。
--       ロールが無い場合はここで止まる。

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'talmo_app') THEN
    RAISE EXCEPTION 'role talmo_app が未作成です。先に prisma/ops/roles.sql を実行してください';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'talmo_batch') THEN
    RAISE EXCEPTION 'role talmo_batch が未作成です。先に prisma/ops/roles.sql を実行してください';
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 1. 非公開スキーマ(法人コンテキストの検証鍵)と、関数用スキーマ
-- ---------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS app_private;
CREATE SCHEMA IF NOT EXISTS app_auth;
CREATE SCHEMA IF NOT EXISTS app_guard;
REVOKE ALL ON SCHEMA app_private FROM PUBLIC;
REVOKE ALL ON SCHEMA app_auth FROM PUBLIC;
REVOKE ALL ON SCHEMA app_guard FROM PUBLIC;

CREATE TABLE app_private.tenant_secret (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  secret    text NOT NULL
);
INSERT INTO app_private.tenant_secret (secret) VALUES (gen_random_uuid()::text || gen_random_uuid()::text);
REVOKE ALL ON app_private.tenant_secret FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 2. 検証済み法人コンテキスト
--    app.company_id は set_config で誰でも書けるため、それだけでは信用しない。
--    app_auth.enter_tenant() だけが(DB内の鍵で作った)証明 app.tenant_proof を一緒に設定でき、
--    app_auth.current_company_id() は証明が合うときだけ法人IDを返す。
--    証明を作る tenant_proof() は誰にも EXECUTE させない(SECURITY DEFINER の関数内からだけ呼ばれる)。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.tenant_proof(p_company text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$ SELECT encode(sha256(convert_to(p_company || ':' || secret, 'UTF8')), 'hex') FROM app_private.tenant_secret $$;
REVOKE ALL ON FUNCTION app_auth.tenant_proof(text) FROM PUBLIC;

CREATE FUNCTION app_auth.current_company_id() RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  c text := nullif(current_setting('app.company_id', true), '');
  p text := current_setting('app.tenant_proof', true);
BEGIN
  IF c IS NULL OR p IS NULL OR p <> app_auth.tenant_proof(c) THEN
    RETURN NULL; -- 未設定・偽造は「法人なし」= テナント表は0行、書込は拒否
  END IF;
  RETURN c;
END
$$;
REVOKE ALL ON FUNCTION app_auth.current_company_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.current_company_id() TO talmo_app, talmo_batch;

-- 法人コンテキストに入る(トランザクション内でのみ有効)。
-- アプリ通常ロールは「利用者」を必ず渡す: その利用者が実在・有効で、その法人に属することをDBが確認する。
-- つまりアプリは、法人IDだけを任意に選んで入ることができない(リクエスト由来の法人IDの取り違えをDBが検出する)。
-- 同じトランザクション内で別の法人へ切り替えることはできない。
CREATE FUNCTION app_auth.enter_tenant(p_company_id text, p_user_id text) RETURNS text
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
  RETURN p_company_id;
END
$$;
REVOKE ALL ON FUNCTION app_auth.enter_tenant(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.enter_tenant(text, text) TO talmo_app, talmo_batch;

-- バッチ・移行・法人単位のエクスポート/削除用: 利用者なしで法人に入る。アプリ通常ロールには付与しない。
CREATE FUNCTION app_auth.enter_tenant_system(p_company_id text) RETURNS text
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
  IF NOT EXISTS (SELECT 1 FROM public.companies WHERE id = p_company_id) THEN
    RAISE EXCEPTION 'unknown tenant' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.company_id', p_company_id, true);
  PERFORM set_config('app.user_id', '', true);
  PERFORM set_config('app.tenant_proof', app_auth.tenant_proof(p_company_id), true);
  RETURN p_company_id;
END
$$;
REVOKE ALL ON FUNCTION app_auth.enter_tenant_system(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.enter_tenant_system(text) TO talmo_batch;

-- ---------------------------------------------------------------------
-- 3. 認証用の読取(法人が決まる前にだけ必要)。RLSを越える読取はこの2関数だけ。
--    ログインID・利用者IDで1件引くだけで、一覧・検索はできない。呼び出し元は src/lib/auth と src/lib/talmo/authz.ts に限る(試験で固定)。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.find_user_by_login(p_login text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT u.id, u."loginId", u.name, u."passwordHash", u.role, u."isActive", u."companyId", u."employeeId" FROM public.users u WHERE u."loginId" = p_login $$;

CREATE FUNCTION app_auth.find_user_by_id(p_id text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT u.id, u."loginId", u.name, u."passwordHash", u.role, u."isActive", u."companyId", u."employeeId" FROM public.users u WHERE u.id = p_id $$;

REVOKE ALL ON FUNCTION app_auth.find_user_by_login(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_auth.find_user_by_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_login(text) TO talmo_app, talmo_batch;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_id(text) TO talmo_app, talmo_batch;

-- ---------------------------------------------------------------------
-- 4. 親子の法人整合(複合外部キーで守れない参照・不変条件)
-- ---------------------------------------------------------------------
-- 4a. companyId は作成後に変えられない(行を別法人へ移すことも、親の法人を変えて子とずらすこともできない)
CREATE FUNCTION app_guard.forbid_company_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."companyId" IS DISTINCT FROM OLD."companyId" THEN
    RAISE EXCEPTION 'companyId is immutable (%.%)', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

-- 4b. 外部キーを張らない参照(操作者ID・従業員ID)が、同じ法人の行を指していることを検査する。
--     引数: 'カラム名:参照先テーブル' を並べる。SECURITY DEFINER なのでRLSに関係なく法人IDだけで判定する。
--     NULL は検査しない。参照先が無い/別法人のどちらも同じエラー(存在有無を悟らせない)。
CREATE FUNCTION app_guard.assert_same_company() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  spec text; col text; tbl text; v text; ok boolean;
BEGIN
  FOREACH spec IN ARRAY TG_ARGV LOOP
    col := split_part(spec, ':', 1);
    tbl := split_part(spec, ':', 2);
    v := to_jsonb(NEW) ->> col;
    IF v IS NULL THEN CONTINUE; END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = $1 AND "companyId" = $2)', tbl) INTO ok USING v, NEW."companyId";
    IF NOT ok THEN
      RAISE EXCEPTION 'cross-company or unknown reference on %.%', TG_TABLE_NAME, col USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;

-- 4c. 旧給与アプリ(legacy.users)とTALMO(public.users)で loginId を重複させない(ログイン画面が法人を入力させないため)
CREATE FUNCTION app_guard.unique_login_across_schemas() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_TABLE_SCHEMA = 'public' THEN
    IF EXISTS (SELECT 1 FROM legacy.users WHERE "loginId" = NEW."loginId") THEN
      RAISE EXCEPTION 'loginId already in use' USING ERRCODE = '23505';
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM public.users WHERE "loginId" = NEW."loginId") THEN
      RAISE EXCEPTION 'loginId already in use' USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION app_guard.forbid_company_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_guard.assert_same_company() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_guard.unique_login_across_schemas() FROM PUBLIC;

CREATE TRIGGER trg_login_unique_public BEFORE INSERT OR UPDATE OF "loginId" ON public.users
  FOR EACH ROW EXECUTE FUNCTION app_guard.unique_login_across_schemas();
CREATE TRIGGER trg_login_unique_legacy BEFORE INSERT OR UPDATE OF "loginId" ON legacy.users
  FOR EACH ROW EXECUTE FUNCTION app_guard.unique_login_across_schemas();

DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'users','employees','stores','store_managers','employee_stores','fixed_shifts',
    'shift_periods','shift_preferences','shift_assignments','shift_publications','shift_change_logs',
    'time_events','attendance_corrections','attendance_closes','attendance_records',
    'pay_terms','pay_rules','holiday_dates','monthly_overtime_inputs','deduction_decisions',
    'payroll_runs','payroll_run_lines','payroll_outputs','audit_logs'
  ];
  legacy_tables text[] := ARRAY[
    'users','employees','employee_monthly_deductions','payroll_imports','payroll_records','payroll_snapshots','audit_logs'
  ];
  -- 外部キーを張らない参照: テーブル => トリガー引数(カラム:参照先)
  soft_refs jsonb := '{
    "shift_publications":      ["publishedById:users"],
    "shift_change_logs":       ["actorId:users","employeeId:employees"],
    "attendance_corrections":  ["decidedById:users"],
    "attendance_closes":       ["closedById:users"],
    "pay_rules":               ["updatedById:users"],
    "holiday_dates":           ["createdById:users"],
    "monthly_overtime_inputs": ["decidedById:users"],
    "deduction_decisions":     ["decidedById:users"],
    "payroll_runs":            ["finalizedById:users"],
    "payroll_run_lines":       ["employeeId:employees"],
    "payroll_outputs":         ["createdById:users"],
    "audit_logs":              ["userId:users"]
  }';
  args text;
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    -- companyId は空文字不可(NOT NULL は baseline で付与済み)
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (length("companyId") > 0)', t, t || '_company_nonempty');
    EXECUTE format('CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.%I FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change()', t);

    IF soft_refs ? t THEN
      SELECT string_agg(quote_literal(x), ', ') INTO args FROM jsonb_array_elements_text(soft_refs -> t) AS x;
      EXECUTE format('CREATE TRIGGER trg_same_company_refs BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION app_guard.assert_same_company(%s)', t, args);
    END IF;

    -- RLS: 法人コンテキストが検証済みで、行の companyId と一致するときだけ見える・書ける
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I FOR ALL TO talmo_app USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id())', t);
  END LOOP;

  -- 旧給与アプリ(legacy): 法人コンテキストの中からは見えない・書けない。旧管理者は法人コンテキストなしで接続する
  FOREACH t IN ARRAY legacy_tables LOOP
    EXECUTE format('ALTER TABLE legacy.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY legacy_only_outside_tenant ON legacy.%I FOR ALL TO talmo_app USING (app_auth.current_company_id() IS NULL) WITH CHECK (app_auth.current_company_id() IS NULL)', t);
  END LOOP;
END $$;

-- users.role はTALMOの3役割だけ(旧管理者 admin は legacy.users)
ALTER TABLE public.users ADD CONSTRAINT users_role_check CHECK (role IN ('employee', 'manager', 'payroll'));

-- companies: 自法人の1行だけ参照できる。作成・変更・削除はアプリ通常ロールには許可しない(オンボーディングはバッチ/管理ロール)
ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.companies FOR SELECT TO talmo_app USING (id = app_auth.current_company_id());

-- ---------------------------------------------------------------------
-- 5. 権限(最小権限)。アプリ通常ロール talmo_app は DDL・TRUNCATE(RLSを素通りする)・RLS変更ができない。
-- ---------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA legacy FROM PUBLIC;

GRANT USAGE ON SCHEMA public, legacy, app_auth TO talmo_app;
GRANT USAGE ON SCHEMA public, legacy, app_auth, app_guard TO talmo_batch;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users','employees','stores','store_managers','employee_stores','fixed_shifts',
    'shift_periods','shift_preferences','shift_assignments','shift_publications','shift_change_logs',
    'time_events','attendance_corrections','attendance_closes','attendance_records',
    'pay_terms','pay_rules','holiday_dates','monthly_overtime_inputs','deduction_decisions',
    'payroll_runs','payroll_run_lines'
  ] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO talmo_app', t);
  END LOOP;
  -- 監査ログは追記のみ(アプリからは更新・削除できない)。出力記録も追記のみ
  GRANT SELECT, INSERT ON public.audit_logs, public.payroll_outputs TO talmo_app;
  -- 利用者・従業員・法人の作成はオンボーディング(バッチ)の責務。アプリは削除しない
  REVOKE DELETE ON public.users, public.employees, public.stores FROM talmo_app;
  GRANT SELECT ON public.companies TO talmo_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA legacy TO talmo_app;

  -- バッチ・移行・バックアップ・法人削除用: RLSを越える(BYPASSRLS)。アプリの通常接続では使わない
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO talmo_batch;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA legacy TO talmo_batch;
END $$;

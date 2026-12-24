-- 店長への「給与管理(TALMOの給与ワークスペース)」の明示付与。1人の利用者が、個人の業務・店舗管理・給与管理を1つのログインで使えるようにする。
--
--   - 付与は利用者ごとの1行(public.user_payroll_access)。既定は無し(= 付与なし)。役割(users.role)は変えない。店長のまま、担当店舗の範囲も変わらない。
--   - 表は関数専用(RLS有効・ポリシーなし・talmo_app / talmo_batch に表権限なし)。アプリ(talmo_app)・バッチは付与も取消もできない
--     (自己付与の経路がない)。付与・取消はDB管理ロール(マイグレーションの所有者)だけが、scripts/talmo-payroll-access.ts か SQL で行う。
--   - 付与できるのは「有効な店長(role = 'manager')」だけ(トリガーで検証)。店長でなくなる・無効化されると、付与は自動で消える(再び店長になっても復活しない)。
--   - 付与・取消で users.sessionVersion を増やす: 既存のセッション・端末保持(trusted_devices)が失効し、次のログインで反映される(2FAも再度必要)。
--     付与・取消は audit_logs に残す(個人情報なし。実行者はDB管理ロールなので userId は null、被付与者は targetId、detail に source=db_admin)。
--   - 付与の範囲は、給与の入力・計算・出力、個人情報(年末調整)の閲覧・出力、確定版の振込先の読取のDB側の判定(RLS)。
--     契約・課金(billing)・通知の管理・店長権限の拡大は含めない。
--   - 追加のみ。既存の行・RLS・関数は、給与担当(role = 'payroll')の判定を変えない(店長+付与が加わるだけ)。find_user_by_* は変更しない(旧アプリはそのまま動き、付与は見えない=拒否側に倒れる)。

CREATE TABLE public.user_payroll_access (
  "userId" TEXT NOT NULL,
  "companyId" TEXT NOT NULL CONSTRAINT user_payroll_access_company_nonempty CHECK (length("companyId") > 0),
  "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- 付与の根拠(承認・チケットの番号など。個人情報を入れない)
  reason TEXT NOT NULL CONSTRAINT user_payroll_access_reason_check CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
  CONSTRAINT user_payroll_access_pkey PRIMARY KEY ("userId"),
  -- 利用者は同じ法人のものだけを指せる
  CONSTRAINT user_payroll_access_user_fkey FOREIGN KEY ("userId", "companyId") REFERENCES public.users(id, "companyId") ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE INDEX user_payroll_access_company_idx ON public.user_payroll_access ("companyId");

ALTER TABLE public.user_payroll_access ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_payroll_access FROM PUBLIC;
REVOKE ALL ON public.user_payroll_access FROM talmo_app;
REVOKE ALL ON public.user_payroll_access FROM talmo_batch;

-- 付与は有効な店長だけ(BEFORE INSERT で検証)。行は追加と削除だけ(更新不可)
CREATE FUNCTION app_guard.payroll_access_validate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  -- 対象の利用者行を先にロックし、役割変更・無効化(cleanupトリガー)と直列化する。ロック後の現在の役割・有効状態で検証する
  PERFORM 1 FROM public.users WHERE id = NEW."userId" AND "companyId" = NEW."companyId" AND role = 'manager' AND "isActive" FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payroll access can only be granted to an active manager' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.payroll_access_validate() FROM PUBLIC;
CREATE FUNCTION app_guard.payroll_access_no_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'a payroll access grant cannot be changed; revoke and grant again' USING ERRCODE = '23514';
END
$$;
REVOKE ALL ON FUNCTION app_guard.payroll_access_no_update() FROM PUBLIC;
-- 付与・取消の副作用: 既存セッションの失効(sessionVersion)と監査ログ
CREATE FUNCTION app_guard.payroll_access_effects() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  uid text := CASE WHEN TG_OP = 'INSERT' THEN NEW."userId" ELSE OLD."userId" END;
  cid text := CASE WHEN TG_OP = 'INSERT' THEN NEW."companyId" ELSE OLD."companyId" END;
BEGIN
  -- 利用者ごと削除された場合(カスケード)は何もしない
  IF EXISTS (SELECT 1 FROM public.users WHERE id = uid AND "companyId" = cid) THEN
    UPDATE public.users SET "sessionVersion" = "sessionVersion" + 1, "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = uid AND "companyId" = cid;
    -- 実行者はDB管理ロール(アプリの利用者ではない)ので userId は null。被付与者は targetId
    INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
    VALUES (gen_random_uuid()::text, cid, NULL, CASE WHEN TG_OP = 'INSERT' THEN 'manager_payroll_access_granted' ELSE 'manager_payroll_access_revoked' END, 'User', uid, 'scope=payroll_workspace;source=db_admin');
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app_guard.payroll_access_effects() FROM PUBLIC;
CREATE TRIGGER trg_payroll_access_validate BEFORE INSERT ON public.user_payroll_access FOR EACH ROW EXECUTE FUNCTION app_guard.payroll_access_validate();
CREATE TRIGGER trg_payroll_access_no_update BEFORE UPDATE ON public.user_payroll_access FOR EACH ROW EXECUTE FUNCTION app_guard.payroll_access_no_update();
CREATE TRIGGER trg_payroll_access_effects AFTER INSERT OR DELETE ON public.user_payroll_access FOR EACH ROW EXECUTE FUNCTION app_guard.payroll_access_effects();
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.user_payroll_access FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();

-- 店長でなくなる・無効化されたら付与を消す(役割・有効状態の変更は sessionVersion も自動で増える)
CREATE FUNCTION app_guard.payroll_access_cleanup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  DELETE FROM public.user_payroll_access WHERE "userId" = NEW.id AND "companyId" = NEW."companyId";
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app_guard.payroll_access_cleanup() FROM PUBLIC;
CREATE TRIGGER trg_payroll_access_cleanup AFTER UPDATE OF role, "isActive" ON public.users
  FOR EACH ROW WHEN (OLD.role = 'manager' AND (NEW.role <> 'manager' OR NOT NEW."isActive"))
  EXECUTE FUNCTION app_guard.payroll_access_cleanup();

-- ---------------------------------------------------------------------
-- 判定関数(SECURITY DEFINER。表に権限が無いため、判定はこの関数だけが読む)
-- ---------------------------------------------------------------------
-- 認証・画面・API用: 利用者IDで1件だけ。「有効な店長で、明示付与があり、現在の sessionVersion が引数と一致する」ときだけ true
-- (給与担当・従業員は常に false。付与前に発行されたセッションは、付与がリクエスト中に起きても新しい権限を得られない)
CREATE FUNCTION app_auth.find_payroll_access(p_user text, p_session_version integer) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u JOIN public.user_payroll_access g ON g."userId" = u.id AND g."companyId" = u."companyId"
    WHERE u.id = p_user AND u.role = 'manager' AND u."isActive" AND u."sessionVersion" = p_session_version
  )
$$;
REVOKE ALL ON FUNCTION app_auth.find_payroll_access(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.find_payroll_access(text, integer) TO talmo_app, talmo_batch;

-- RLS用: 検証済みの利用者(現在のコンテキスト)が、その法人の給与担当、または明示付与のある有効な店長か
CREATE FUNCTION app_auth.current_user_payroll_access(p_company text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT p_company IS NOT NULL AND p_company = app_auth.current_company_id() AND EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = app_auth.current_user_id() AND u."companyId" = p_company AND u."isActive"
      AND (u.role = 'payroll' OR (u.role = 'manager' AND EXISTS (SELECT 1 FROM public.user_payroll_access g WHERE g."userId" = u.id AND g."companyId" = u."companyId")))
  )
$$;
REVOKE ALL ON FUNCTION app_auth.current_user_payroll_access(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.current_user_payroll_access(text) TO talmo_app;

-- ---------------------------------------------------------------------
-- 個人情報(年末調整)の読取と、確定版の振込先の読取・追記を、付与された店長にも許す(書込は従来どおり本人だけ)
-- 本人の行は従来どおり(利用者の employeeId = 行の employeeId)
-- ---------------------------------------------------------------------
DROP POLICY tenant_isolation ON public.employee_private_profiles;
CREATE POLICY tenant_isolation ON public.employee_private_profiles FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND (
      app_auth.current_user_payroll_access("companyId")
      OR EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = app_auth.current_user_id() AND u."companyId" = employee_private_profiles."companyId" AND u."isActive"
          AND u."employeeId" = employee_private_profiles."employeeId"
      )
    )
  );

DROP POLICY tenant_isolation ON public.payroll_line_bank_snapshots;
CREATE POLICY tenant_isolation ON public.payroll_line_bank_snapshots FOR SELECT TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND app_auth.current_user_payroll_access("companyId"));
DROP POLICY payroll_insert ON public.payroll_line_bank_snapshots;
CREATE POLICY payroll_insert ON public.payroll_line_bank_snapshots FOR INSERT TO talmo_app
  WITH CHECK ("companyId" = app_auth.current_company_id() AND app_auth.current_user_payroll_access("companyId"));

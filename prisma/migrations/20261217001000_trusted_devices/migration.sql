-- TALMO: 従業員の「この端末でログインを保持」(信頼済み端末)
-- 詳細: docs/TALMO_TRUSTED_DEVICE.md
-- 前提: 20261217000900_dynamic_qr_punch(2FA・セッション失効用バージョン・_tf_company / _tf_audit は 20261217000700)
--
-- 方針:
--   - 端末ごとの資格は、暗号学的乱数の不透明トークン(専用のHttpOnly Cookie)。DBにはそのSHA-256 hashだけを保存する(トークン自体は保存しない)。
--   - 有効期間: 最後に使ってから30日(idle)、最初に発行してから90日(absolute)。この関数が唯一の判定元。いずれも延長の規則はここだけ。
--   - 発行できるのは「2FAを有効にした、在籍中の従業員(role=employee)」本人だけ(本人の検証済みコンテキスト内)。店長・給与担当・旧管理者には発行しない(DBでも拒否)。
--   - 使うたびに、発行時のパスワード指紋・sessionVersion・twoFactorVersion と現在値、利用者の有効状態・役割・在籍・2FA有効を再検証する。
--     パスワード・2FA・役割・有効/無効の変更(sessionVersion / twoFactorVersion の増加)で、その端末は失効する(失効の記録も残す)。
--   - 表には誰も直接アクセスできない(RLS有効・ポリシーなし・表権限なし)。読み書きはすべて SECURITY DEFINER 関数(talmo_app だけが実行可)。
--   - 並行する復旧とログアウトは、端末の行ロックで直列化される(ログアウトが先に確定すれば、復旧は必ず失敗する)。
-- 追加のみ。既存の行・RLS・権限は変更しない。

CREATE TABLE "trusted_devices" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "credentialHash" TEXT NOT NULL,
    "sessionVersion" INTEGER NOT NULL,
    "twoFactorVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,

    CONSTRAINT "trusted_devices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "trusted_devices_token_hash_check" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "trusted_devices_credential_hash_check" CHECK ("credentialHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "trusted_devices_versions_check" CHECK ("sessionVersion" >= 0 AND "twoFactorVersion" >= 0),
    CONSTRAINT "trusted_devices_used_check" CHECK ("lastUsedAt" >= "createdAt"),
    CONSTRAINT "trusted_devices_revoked_check" CHECK (("revokedAt" IS NULL) = ("revokedReason" IS NULL)),
    CONSTRAINT "trusted_devices_company_nonempty" CHECK (length("companyId") > 0)
);
CREATE UNIQUE INDEX "trusted_devices_tokenHash_key" ON "trusted_devices"("tokenHash");
CREATE INDEX "trusted_devices_userId_idx" ON "trusted_devices"("userId");
CREATE INDEX "trusted_devices_companyId_idx" ON "trusted_devices"("companyId");
-- 利用者は同じ法人の行だけを指せる(別法人の利用者IDに結び付けられない)
ALTER TABLE "trusted_devices" ADD CONSTRAINT "trusted_devices_userId_companyId_fkey"
  FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE CASCADE ON UPDATE RESTRICT;

-- 法人は変更できない(他のテナント表と同じ)
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.trusted_devices FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();

-- 関数専用の表(2FAの表と同じ扱い): RLS有効・ポリシーなし・誰にも表権限なし
ALTER TABLE public.trusted_devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.trusted_devices FROM PUBLIC;
REVOKE ALL ON public.trusted_devices FROM talmo_app;
REVOKE ALL ON public.trusted_devices FROM talmo_batch;

-- ---------------------------------------------------------------------
-- 1. 発行(本人の検証済みコンテキストの中。2FA完了後にだけアプリが呼ぶ)
--    戻り値: ok / not_allowed(従業員でない・無効・退職・2FA未設定・重複)
--    1人あたり有効な端末は最大5台。超える分は、最後に使った日が古い端末から失効させる。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.trusted_device_issue(p_user text, p_id text, p_token_hash text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  u record;
BEGIN
  IF p_id IS NULL OR length(p_id) < 8 OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid trusted device input' USING ERRCODE = '22023';
  END IF;
  SELECT x.id, x."passwordHash", x."sessionVersion", x."twoFactorVersion" INTO u
  FROM public.users x
  JOIN public.employees e ON e.id = x."employeeId" AND e."companyId" = x."companyId"
  WHERE x.id = p_user AND x."companyId" = c AND x."isActive" AND x.role = 'employee'
    AND e.status = 'active' AND (e."resignDate" IS NULL OR e."resignDate" > now_utc)
    AND EXISTS (SELECT 1 FROM public.user_two_factor f WHERE f."userId" = x.id AND f."companyId" = x."companyId" AND f."encryptedSecret" IS NOT NULL)
  FOR UPDATE OF x;
  IF NOT FOUND THEN
    RETURN 'not_allowed';
  END IF;
  -- 上限(5台): 新しい1台を足すと5台に収まるよう、古い順に失効
  UPDATE public.trusted_devices d SET "revokedAt" = now_utc, "revokedReason" = 'limit'
  WHERE d.id IN (
    SELECT id FROM public.trusted_devices
    WHERE "userId" = p_user AND "companyId" = c AND "revokedAt" IS NULL
    ORDER BY "lastUsedAt" DESC, "createdAt" DESC OFFSET 4
  );
  INSERT INTO public.trusted_devices (id, "userId", "companyId", "tokenHash", "credentialHash", "sessionVersion", "twoFactorVersion", "createdAt", "lastUsedAt")
  VALUES (p_id, p_user, c, p_token_hash, encode(sha256(convert_to(u."passwordHash", 'UTF8')), 'hex'), u."sessionVersion", u."twoFactorVersion", now_utc, now_utc);
  PERFORM app_auth._tf_audit(c, p_user, 'trusted_device_issued', 'device=' || p_id);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.trusted_device_issue(text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.trusted_device_issue(text, text, text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 2. 復旧(未ログイン。資格は端末トークンのhashだけ)
--    status: ok / invalid(不明) / revoked / expired / stale(利用者の状態が変わった)
--    ok のときだけ利用者の情報を返す。idle(30日)・absolute(90日)・各種の再検証はここで行う。
--    lastUsedAt の更新は10分以上空いたときだけ(書込みを抑える。期限の判定は更新前の値で行う)。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.trusted_device_authenticate(p_token_hash text, p_now timestamptz)
RETURNS TABLE (status text, "deviceId" text, "userId" text, "loginId" text, name text, role text, "credentialVersion" text,
               "sessionVersion" integer, "twoFactorVersion" integer, "expiresAtMs" double precision)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  d record;
  u record;
  reason text;
  expires_utc timestamp;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::int, NULL::int, NULL::double precision;
    RETURN;
  END IF;
  SELECT * INTO d FROM public.trusted_devices t WHERE t."tokenHash" = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::int, NULL::int, NULL::double precision;
    RETURN;
  END IF;
  IF d."revokedAt" IS NOT NULL THEN
    RETURN QUERY SELECT 'revoked'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::int, NULL::int, NULL::double precision;
    RETURN;
  END IF;
  IF now_utc >= d."lastUsedAt" + interval '30 days' OR now_utc >= d."createdAt" + interval '90 days' OR now_utc < d."createdAt" THEN
    UPDATE public.trusted_devices SET "revokedAt" = now_utc, "revokedReason" = 'expired' WHERE id = d.id;
    RETURN QUERY SELECT 'expired'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::int, NULL::int, NULL::double precision;
    RETURN;
  END IF;
  SELECT x.id, x."loginId", x.name, x.role, x."passwordHash", x."sessionVersion", x."twoFactorVersion",
         x."isActive", e.status AS emp_status, e."resignDate" AS resign_date,
         EXISTS (SELECT 1 FROM public.user_two_factor f WHERE f."userId" = x.id AND f."companyId" = x."companyId" AND f."encryptedSecret" IS NOT NULL) AS tf
    INTO u
  FROM public.users x
  LEFT JOIN public.employees e ON e.id = x."employeeId" AND e."companyId" = x."companyId"
  WHERE x.id = d."userId" AND x."companyId" = d."companyId";
  reason := CASE
    WHEN NOT FOUND THEN 'user_gone'
    WHEN NOT u."isActive" THEN 'inactive'
    WHEN u.role <> 'employee' THEN 'role'
    WHEN u.emp_status IS DISTINCT FROM 'active' OR (u.resign_date IS NOT NULL AND u.resign_date <= now_utc) THEN 'employment'
    WHEN NOT u.tf THEN 'two_factor_off'
    WHEN u."sessionVersion" <> d."sessionVersion" OR u."twoFactorVersion" <> d."twoFactorVersion" THEN 'version'
    WHEN encode(sha256(convert_to(u."passwordHash", 'UTF8')), 'hex') <> d."credentialHash" THEN 'password'
    ELSE NULL
  END;
  IF reason IS NOT NULL THEN
    UPDATE public.trusted_devices SET "revokedAt" = now_utc, "revokedReason" = reason WHERE id = d.id;
    PERFORM app_auth._tf_audit(d."companyId", d."userId", 'trusted_device_revoked', 'device=' || d.id || ' reason=' || reason);
    RETURN QUERY SELECT 'stale'::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::int, NULL::int, NULL::double precision;
    RETURN;
  END IF;
  IF d."lastUsedAt" < now_utc - interval '10 minutes' THEN
    UPDATE public.trusted_devices SET "lastUsedAt" = now_utc WHERE id = d.id;
    d."lastUsedAt" := now_utc;
  END IF;
  expires_utc := least(d."lastUsedAt" + interval '30 days', d."createdAt" + interval '90 days');
  PERFORM app_auth._tf_audit(d."companyId", d."userId", 'trusted_device_restored', 'device=' || d.id);
  RETURN QUERY SELECT 'ok'::text, d.id, u.id, u."loginId", u.name, u.role,
    encode(sha256(convert_to(u."passwordHash", 'UTF8')), 'hex'), u."sessionVersion", u."twoFactorVersion",
    (extract(epoch FROM (expires_utc AT TIME ZONE 'UTC')) * 1000)::double precision;
END
$$;
REVOKE ALL ON FUNCTION app_auth.trusted_device_authenticate(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.trusted_device_authenticate(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 3. 失効(ログアウト。この端末のトークンだけ。未ログインでも呼べる: 資格はトークンのhash)
--    戻り値: ok(今回失効) / not_found(不明・すでに失効)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.trusted_device_revoke(p_token_hash text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  d record;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN 'not_found';
  END IF;
  SELECT * INTO d FROM public.trusted_devices t WHERE t."tokenHash" = p_token_hash FOR UPDATE;
  IF NOT FOUND OR d."revokedAt" IS NOT NULL THEN
    RETURN 'not_found';
  END IF;
  UPDATE public.trusted_devices SET "revokedAt" = now_utc, "revokedReason" = 'logout' WHERE id = d.id;
  PERFORM app_auth._tf_audit(d."companyId", d."userId", 'trusted_device_revoked', 'device=' || d.id || ' reason=logout');
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.trusted_device_revoke(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.trusted_device_revoke(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 4. 復旧セッションの端末確認(読み取りのみ。業務のリクエストごとに、復旧で作ったセッションが指す端末が有効かを確認する)
--    true になるのは、その端末の行が (a) 指定の本人・法人のものと一致し、(b) 失効しておらず、(c) 30日(idle)・90日(absolute)の期限内で、
--    (d) 利用者が有効・従業員・在籍・2FA有効で、(e) 発行時の sessionVersion / twoFactorVersion / パスワード指紋が現在と一致するとき。
--    判定は trusted_device_authenticate と同じ規則(状態は変更しない。失効の記録は復旧・ログアウト側が行う)。
--    ログアウトで端末が失効すれば、同時の復旧で発行された業務Cookieも、次のリクエストから使えなくなる。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.trusted_device_session_valid(p_device text, p_user text, p_company text, p_now timestamptz) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  ok boolean;
BEGIN
  IF p_device IS NULL OR p_user IS NULL OR p_company IS NULL OR length(p_company) = 0 THEN
    RETURN false;
  END IF;
  SELECT true INTO ok
  FROM public.trusted_devices d
  JOIN public.users x ON x.id = d."userId" AND x."companyId" = d."companyId"
  JOIN public.employees e ON e.id = x."employeeId" AND e."companyId" = x."companyId"
  WHERE d.id = p_device AND d."userId" = p_user AND d."companyId" = p_company
    AND d."revokedAt" IS NULL
    AND now_utc < d."lastUsedAt" + interval '30 days' AND now_utc < d."createdAt" + interval '90 days' AND now_utc >= d."createdAt"
    AND x."isActive" AND x.role = 'employee'
    AND e.status = 'active' AND (e."resignDate" IS NULL OR e."resignDate" > now_utc)
    AND EXISTS (SELECT 1 FROM public.user_two_factor f WHERE f."userId" = x.id AND f."companyId" = x."companyId" AND f."encryptedSecret" IS NOT NULL)
    AND x."sessionVersion" = d."sessionVersion" AND x."twoFactorVersion" = d."twoFactorVersion"
    AND encode(sha256(convert_to(x."passwordHash", 'UTF8')), 'hex') = d."credentialHash";
  RETURN COALESCE(ok, false);
END
$$;
REVOKE ALL ON FUNCTION app_auth.trusted_device_session_valid(text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.trusted_device_session_valid(text, text, text, timestamptz) TO talmo_app;

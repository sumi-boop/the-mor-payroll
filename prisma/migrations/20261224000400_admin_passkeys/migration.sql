-- TALMO: 店長(manager)・給与担当(payroll)のパスキー(WebAuthn)。TOTP と並ぶ第二要素で、登録済みならログイン・step-up の既定になる。
-- 詳細: docs/TALMO_ADMIN_PASSKEYS.md / docs/TALMO_TWO_FACTOR_AUTH.md
-- 前提: 20261224000200_shift_assignment_drafts(および 20261217000700_two_factor_auth)
--
-- 方針:
--   - 公開鍵・credentialId・署名カウンター・チャレンジは、talmo_app に表権限を一切与えない2表に置く。読み書きはすべて SECURITY DEFINER 関数経由で、
--     「検証済みの利用者コンテキスト(app_auth.current_user_id())が対象本人であること」をDBが確認する(別利用者・別法人からは読めない・変えられない)。
--   - チャレンジは用途(register / login / step_up)ごとに別。法人・利用者・セッション(authAt)・sessionVersion・twoFactorVersion に結び付き、短命(2分)で一回限り。
--     消費は1文の条件付きUPDATE(行ロック)で原子的に行い、同時の2リクエストのうち1つだけが成功する。消費済みの行は変更できない(トリガー)。
--   - 署名カウンターは、条件付きUPDATE(0のまま、または厳密に増加)で更新し、トリガーでも減少を拒否する。失効した資格情報は変更できない。
--   - 第一の第二要素の登録(bootstrap)は、利用者の行ロックの下で「TOTP・パスキーのどちらも無い」ことを確認して挿入する(同時の2つの登録は1つだけ成功)。
--     すでに第二要素がある場合の追加(add)は、アプリ層が「直近のstep-upが有効な2FA完了済みセッション」だけに許す(DBは別のモードでの挿入を拒否する)。
--   - 特権ロールは、最後の第二要素(最後のパスキー、かつ TOTP が無いとき)を失効できない。
--   - find_user_by_* の twoFactorEnabled は「TOTP またはパスキーがある」を意味する(特権ロールの fail-closed 判定がパスキーだけの利用者でも働く)。
--     従来の列に totpEnabled・passkeyCount を足す(戻り値の列が増えるため作り直す)。
--   - 2FAの緊急解除(二者承認)は、パスキーも削除する(app_private の変更関数を差し替える)。

-- ---------------------------------------------------------------------
-- 1. admin_passkeys(資格情報。公開鍵のみ)
-- ---------------------------------------------------------------------
CREATE TABLE "admin_passkeys" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "publicKey" BYTEA NOT NULL,
    "counter" BIGINT NOT NULL DEFAULT 0,
    "transports" TEXT[] NOT NULL DEFAULT '{}',
    "deviceType" TEXT NOT NULL,
    "backedUp" BOOLEAN NOT NULL DEFAULT false,
    "rpId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "admin_passkeys_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "admin_passkeys_credential_check" CHECK (length("credentialId") BETWEEN 16 AND 512 AND "credentialId" ~ '^[A-Za-z0-9_-]+$'),
    CONSTRAINT "admin_passkeys_key_check" CHECK (octet_length("publicKey") BETWEEN 32 AND 2048),
    CONSTRAINT "admin_passkeys_counter_check" CHECK ("counter" BETWEEN 0 AND 4294967295),
    CONSTRAINT "admin_passkeys_transports_check" CHECK (cardinality("transports") <= 8 AND array_position("transports", NULL) IS NULL),
    CONSTRAINT "admin_passkeys_device_check" CHECK ("deviceType" IN ('singleDevice', 'multiDevice')),
    CONSTRAINT "admin_passkeys_rpid_check" CHECK ("rpId" ~ '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'),
    CONSTRAINT "admin_passkeys_label_check" CHECK (length("label") BETWEEN 1 AND 40 AND "label" !~ '[[:cntrl:]]')
);
CREATE UNIQUE INDEX "admin_passkeys_credentialId_key" ON "admin_passkeys"("credentialId");
CREATE INDEX "admin_passkeys_companyId_userId_idx" ON "admin_passkeys"("companyId", "userId");
CREATE INDEX "admin_passkeys_active_idx" ON "admin_passkeys"("userId") WHERE "revokedAt" IS NULL;
ALTER TABLE "admin_passkeys" ADD CONSTRAINT "admin_passkeys_userId_companyId_fkey"
  FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE CASCADE ON UPDATE RESTRICT;

-- 公開鍵・credentialId・RP ID・所有者は不変。カウンターは減らせない。失効後は一切変更できない
CREATE FUNCTION app_guard.admin_passkey_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."revokedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a revoked passkey cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW."credentialId" IS DISTINCT FROM OLD."credentialId"
     OR NEW."publicKey" IS DISTINCT FROM OLD."publicKey" OR NEW."rpId" IS DISTINCT FROM OLD."rpId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."deviceType" IS DISTINCT FROM OLD."deviceType" OR NEW."label" IS DISTINCT FROM OLD."label" THEN
    RAISE EXCEPTION 'passkey credential fields are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW."counter" < OLD."counter" THEN
    RAISE EXCEPTION 'passkey signature counter cannot decrease' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.admin_passkey_guard() FROM PUBLIC;
CREATE TRIGGER trg_admin_passkey_guard BEFORE UPDATE ON public.admin_passkeys FOR EACH ROW EXECUTE FUNCTION app_guard.admin_passkey_guard();

-- ---------------------------------------------------------------------
-- 2. admin_passkey_challenges(短命・一回限りのチャレンジ)
-- ---------------------------------------------------------------------
CREATE TABLE "admin_passkey_challenges" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "mode" TEXT,
    "challenge" TEXT NOT NULL,
    "sessionAuthAt" BIGINT NOT NULL,
    "sessionBinding" TEXT NOT NULL,
    "sessionVersion" INTEGER NOT NULL,
    "twoFactorVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),

    CONSTRAINT "admin_passkey_challenges_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "admin_passkey_challenges_purpose_check" CHECK ("purpose" IN ('register', 'login', 'step_up')),
    CONSTRAINT "admin_passkey_challenges_mode_check" CHECK (("purpose" = 'register') = ("mode" IS NOT NULL) AND ("mode" IS NULL OR "mode" IN ('bootstrap', 'add'))),
    CONSTRAINT "admin_passkey_challenges_challenge_check" CHECK ("challenge" ~ '^[A-Za-z0-9_-]{32,128}$'),
    CONSTRAINT "admin_passkey_challenges_versions_check" CHECK ("sessionVersion" >= 0 AND "twoFactorVersion" >= 0 AND "sessionAuthAt" > 0 AND "sessionBinding" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "admin_passkey_challenges_ttl_check" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '5 minutes')
);
CREATE UNIQUE INDEX "admin_passkey_challenges_challenge_key" ON "admin_passkey_challenges"("challenge");
-- 同じ利用者・用途・セッションで未消費のチャレンジは1つだけ(新しく発行すると前のものは置き換わる)
CREATE UNIQUE INDEX "admin_passkey_challenges_open_key" ON "admin_passkey_challenges"("userId", "purpose", "sessionBinding") WHERE "consumedAt" IS NULL;
CREATE INDEX "admin_passkey_challenges_companyId_userId_idx" ON "admin_passkey_challenges"("companyId", "userId");
ALTER TABLE "admin_passkey_challenges" ADD CONSTRAINT "admin_passkey_challenges_userId_companyId_fkey"
  FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE CASCADE ON UPDATE RESTRICT;

-- 消費済みは変更できない。結び付きの列は不変。消費は NULL → 時刻の1回だけ
CREATE FUNCTION app_guard.admin_passkey_challenge_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."consumedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a consumed passkey challenge cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW.purpose IS DISTINCT FROM OLD.purpose OR NEW.mode IS DISTINCT FROM OLD.mode
     OR NEW.challenge IS DISTINCT FROM OLD.challenge OR NEW."sessionAuthAt" IS DISTINCT FROM OLD."sessionAuthAt" OR NEW."sessionBinding" IS DISTINCT FROM OLD."sessionBinding"
     OR NEW."sessionVersion" IS DISTINCT FROM OLD."sessionVersion" OR NEW."twoFactorVersion" IS DISTINCT FROM OLD."twoFactorVersion"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    RAISE EXCEPTION 'passkey challenge fields are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.admin_passkey_challenge_guard() FROM PUBLIC;
CREATE TRIGGER trg_admin_passkey_challenge_guard BEFORE UPDATE ON public.admin_passkey_challenges FOR EACH ROW EXECUTE FUNCTION app_guard.admin_passkey_challenge_guard();

-- 法人整合・RLS・権限(どのアプリ系ロールにも表権限を与えない。関数経由のみ)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['admin_passkeys', 'admin_passkey_challenges'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (length("companyId") > 0)', t, t || '_company_nonempty');
    EXECUTE format('CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.%I FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change()', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM talmo_app', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM talmo_batch', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- 3. 認証用の読取に「TOTP の有無」「有効なパスキー数」を足す。twoFactorEnabled は「どちらかがある」
--    (特権ロールの 2FA 未設定の判定・2FA未完了セッションの業務拒否が、パスキーだけの利用者でも働く)
-- ---------------------------------------------------------------------
DROP FUNCTION app_auth.find_user_by_login(text);
DROP FUNCTION app_auth.find_user_by_id(text);

CREATE FUNCTION app_auth.find_user_by_login(p_login text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text,
               "sessionVersion" integer, "twoFactorVersion" integer, "twoFactorEnabled" boolean, "totpEnabled" boolean, "passkeyCount" integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT x.id, x."loginId", x.name, x."passwordHash", x.role, x."isActive", x."companyId", x."employeeId", x."sessionVersion", x."twoFactorVersion",
        (x.totp OR x.pk > 0), x.totp, x.pk
      FROM (SELECT u.*,
        EXISTS (SELECT 1 FROM public.user_two_factor f WHERE f."userId" = u.id AND f."companyId" = u."companyId" AND f."encryptedSecret" IS NOT NULL) AS totp,
        (SELECT count(*)::int FROM public.admin_passkeys k WHERE k."userId" = u.id AND k."companyId" = u."companyId" AND k."revokedAt" IS NULL) AS pk
        FROM public.users u WHERE u."loginId" = p_login) x $$;

CREATE FUNCTION app_auth.find_user_by_id(p_id text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text,
               "sessionVersion" integer, "twoFactorVersion" integer, "twoFactorEnabled" boolean, "totpEnabled" boolean, "passkeyCount" integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT x.id, x."loginId", x.name, x."passwordHash", x.role, x."isActive", x."companyId", x."employeeId", x."sessionVersion", x."twoFactorVersion",
        (x.totp OR x.pk > 0), x.totp, x.pk
      FROM (SELECT u.*,
        EXISTS (SELECT 1 FROM public.user_two_factor f WHERE f."userId" = u.id AND f."companyId" = u."companyId" AND f."encryptedSecret" IS NOT NULL) AS totp,
        (SELECT count(*)::int FROM public.admin_passkeys k WHERE k."userId" = u.id AND k."companyId" = u."companyId" AND k."revokedAt" IS NULL) AS pk
        FROM public.users u WHERE u.id = p_id) x $$;

REVOKE ALL ON FUNCTION app_auth.find_user_by_login(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_auth.find_user_by_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_login(text) TO talmo_app, talmo_batch;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_id(text) TO talmo_app, talmo_batch;

-- ---------------------------------------------------------------------
-- 4. 内部ヘルパー: 有効な第二要素の数(TOTP 0/1 + 有効なパスキー数)。呼び出し側が利用者の行をロックしていること
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth._pk_factor_count(p_company text, p_user text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT (SELECT count(*)::int FROM public.user_two_factor f WHERE f."userId" = p_user AND f."companyId" = p_company AND f."encryptedSecret" IS NOT NULL)
       + (SELECT count(*)::int FROM public.admin_passkeys k WHERE k."userId" = p_user AND k."companyId" = p_company AND k."revokedAt" IS NULL)
$$;
REVOKE ALL ON FUNCTION app_auth._pk_factor_count(text, text) FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 5. 一覧(有効なパスキー。公開鍵・カウンターを含む。検証はアプリ側の WebAuthn ライブラリが行う)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.passkey_list(p_user text)
RETURNS TABLE (id text, "credentialId" text, "publicKey" bytea, counter bigint, transports text[], "deviceType" text, "backedUp" boolean, "rpId" text,
               label text, "createdAt" timestamp, "lastUsedAt" timestamp)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
BEGIN
  RETURN QUERY SELECT k.id, k."credentialId", k."publicKey", k.counter, k.transports, k."deviceType", k."backedUp", k."rpId", k.label, k."createdAt", k."lastUsedAt"
    FROM public.admin_passkeys k WHERE k."userId" = p_user AND k."companyId" = c AND k."revokedAt" IS NULL ORDER BY k."createdAt", k.id;
END
$$;
REVOKE ALL ON FUNCTION app_auth.passkey_list(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.passkey_list(text) TO talmo_app;

-- ---------------------------------------------------------------------
-- 6. チャレンジの発行。セッション(authAt・sessionVersion・twoFactorVersion)がDBの現在値と一致し、用途ごとの条件を満たすときだけ。
--    戻り値: ok / stale(失効・版の不一致・無効な利用者)/ not_allowed(役割・モードの不一致)/ limit(登録数の上限)/ no_passkey(login・step_up で登録なし)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.passkey_begin(p_user text, p_purpose text, p_mode text, p_challenge text, p_auth_at bigint, p_binding text, p_sv integer, p_tfv integer, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  u record;
  factors integer;
  active_keys integer;
BEGIN
  IF p_purpose NOT IN ('register', 'login', 'step_up') OR (p_purpose = 'register') <> (p_mode IS NOT NULL) OR (p_mode IS NOT NULL AND p_mode NOT IN ('bootstrap', 'add'))
     OR p_challenge !~ '^[A-Za-z0-9_-]{32,128}$' OR p_auth_at IS NULL OR p_auth_at <= 0 OR p_binding IS NULL OR p_binding !~ '^[0-9a-f]{64}$' OR p_sv IS NULL OR p_tfv IS NULL THEN
    RAISE EXCEPTION 'invalid passkey challenge input' USING ERRCODE = '22023';
  END IF;
  SELECT x.role, x."isActive", x."sessionVersion", x."twoFactorVersion" INTO u FROM public.users x WHERE x.id = p_user AND x."companyId" = c FOR UPDATE;
  IF NOT FOUND OR NOT u."isActive" OR u."sessionVersion" <> p_sv OR u."twoFactorVersion" <> p_tfv THEN RETURN 'stale'; END IF;
  SELECT count(*)::int INTO active_keys FROM public.admin_passkeys WHERE "userId" = p_user AND "companyId" = c AND "revokedAt" IS NULL;
  IF p_purpose = 'register' THEN
    IF u.role NOT IN ('manager', 'payroll') THEN RETURN 'not_allowed'; END IF;
    factors := app_auth._pk_factor_count(c, p_user);
    IF (p_mode = 'bootstrap' AND factors <> 0) OR (p_mode = 'add' AND factors = 0) THEN RETURN 'not_allowed'; END IF;
    IF active_keys >= 10 THEN RETURN 'limit'; END IF;
  ELSIF active_keys = 0 THEN
    RETURN 'no_passkey';
  END IF;
  -- 古い行の掃除(消費済み・期限切れから1時間以上)と、同じ用途・セッションの未消費チャレンジの置き換え
  DELETE FROM public.admin_passkey_challenges WHERE "userId" = p_user AND "companyId" = c
    AND (("consumedAt" IS NOT NULL AND "consumedAt" < now_utc - interval '1 hour') OR "expiresAt" < now_utc - interval '1 hour'
         OR ("consumedAt" IS NULL AND purpose = p_purpose AND "sessionBinding" = p_binding));
  INSERT INTO public.admin_passkey_challenges (id, "userId", "companyId", purpose, mode, challenge, "sessionAuthAt", "sessionBinding", "sessionVersion", "twoFactorVersion", "createdAt", "expiresAt")
  VALUES (gen_random_uuid()::text, p_user, c, p_purpose, p_mode, p_challenge, p_auth_at, p_binding, p_sv, p_tfv, now_utc, now_utc + interval '2 minutes');
  IF p_purpose = 'register' THEN
    PERFORM app_auth._tf_audit(c, p_user, 'passkey_registration_started', 'mode=' || p_mode);
  END IF;
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.passkey_begin(text, text, text, text, bigint, text, integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.passkey_begin(text, text, text, text, bigint, text, integer, integer, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 7. チャレンジの消費(一回限り)。同じ用途・セッション・版で、未消費・期限内・利用者が有効で版が現在値と一致するものを、1文で消費する。
--    検証の「前」に消費する(検証に失敗してもそのチャレンジは再利用できない)。並行の2リクエストのうち1つだけが行を得る
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.passkey_consume(p_user text, p_purpose text, p_binding text, p_sv integer, p_tfv integer, p_now timestamptz)
RETURNS TABLE (status text, challenge text, mode text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  got_challenge text;
  got_mode text;
BEGIN
  IF p_purpose NOT IN ('register', 'login', 'step_up') THEN
    RAISE EXCEPTION 'invalid passkey purpose' USING ERRCODE = '22023';
  END IF;
  UPDATE public.admin_passkey_challenges ch SET "consumedAt" = now_utc
    FROM public.users u
    WHERE ch."userId" = p_user AND ch."companyId" = c AND ch.purpose = p_purpose AND ch."sessionBinding" = p_binding
      AND ch."sessionVersion" = p_sv AND ch."twoFactorVersion" = p_tfv AND ch."consumedAt" IS NULL AND ch."expiresAt" > now_utc
      AND u.id = ch."userId" AND u."companyId" = ch."companyId" AND u."isActive" AND u."sessionVersion" = p_sv AND u."twoFactorVersion" = p_tfv
    RETURNING ch.challenge, ch.mode INTO got_challenge, got_mode;
  IF got_challenge IS NULL THEN
    RETURN QUERY SELECT 'none'::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'ok'::text, got_challenge, got_mode;
END
$$;
REVOKE ALL ON FUNCTION app_auth.passkey_consume(text, text, text, integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.passkey_consume(text, text, text, integer, integer, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 8. 登録の確定。利用者の行をロックして、モード(bootstrap=第二要素なし / add=すでにあり)・役割・上限・版を再確認してから挿入する。
--    成功したら twoFactorVersion を増やす(他端末のセッションは失効)。戻り値: ok / stale / not_allowed / limit / duplicate
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.passkey_add(
  p_user text, p_mode text, p_credential_id text, p_public_key bytea, p_counter bigint, p_transports text[], p_device_type text, p_backed_up boolean,
  p_rp_id text, p_label text, p_sv integer, p_tfv integer, p_now timestamptz
) RETURNS TABLE (status text, "twoFactorVersion" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  u record;
  factors integer;
  active_keys integer;
  ver integer;
BEGIN
  IF p_mode NOT IN ('bootstrap', 'add') OR p_sv IS NULL OR p_tfv IS NULL THEN
    RAISE EXCEPTION 'invalid passkey input' USING ERRCODE = '22023';
  END IF;
  SELECT x.role, x."isActive", x."sessionVersion", x."twoFactorVersion" INTO u FROM public.users x WHERE x.id = p_user AND x."companyId" = c FOR UPDATE;
  IF NOT FOUND OR NOT u."isActive" OR u."sessionVersion" <> p_sv OR u."twoFactorVersion" <> p_tfv THEN
    RETURN QUERY SELECT 'stale'::text, NULL::int;
    RETURN;
  END IF;
  IF u.role NOT IN ('manager', 'payroll') THEN
    RETURN QUERY SELECT 'not_allowed'::text, NULL::int;
    RETURN;
  END IF;
  factors := app_auth._pk_factor_count(c, p_user);
  IF (p_mode = 'bootstrap' AND factors <> 0) OR (p_mode = 'add' AND factors = 0) THEN
    RETURN QUERY SELECT 'not_allowed'::text, NULL::int;
    RETURN;
  END IF;
  SELECT count(*)::int INTO active_keys FROM public.admin_passkeys WHERE "userId" = p_user AND "companyId" = c AND "revokedAt" IS NULL;
  IF active_keys >= 10 THEN
    RETURN QUERY SELECT 'limit'::text, NULL::int;
    RETURN;
  END IF;
  BEGIN
    INSERT INTO public.admin_passkeys (id, "userId", "companyId", "credentialId", "publicKey", counter, transports, "deviceType", "backedUp", "rpId", label, "createdAt")
    VALUES (gen_random_uuid()::text, p_user, c, p_credential_id, p_public_key, p_counter, p_transports, p_device_type, p_backed_up, p_rp_id, p_label, now_utc);
  EXCEPTION WHEN unique_violation THEN
    RETURN QUERY SELECT 'duplicate'::text, NULL::int;
    RETURN;
  END;
  UPDATE public.users x SET "twoFactorVersion" = x."twoFactorVersion" + 1, "updatedAt" = now_utc WHERE x.id = p_user AND x."companyId" = c
    RETURNING x."twoFactorVersion" INTO ver;
  PERFORM app_auth._tf_audit(c, p_user, 'passkey_registered', 'mode=' || p_mode || ' deviceType=' || p_device_type || ' backedUp=' || p_backed_up::text);
  RETURN QUERY SELECT 'ok'::text, ver;
END
$$;
REVOKE ALL ON FUNCTION app_auth.passkey_add(text, text, text, bytea, bigint, text[], text, boolean, text, text, integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.passkey_add(text, text, text, bytea, bigint, text[], text, boolean, text, text, integer, integer, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 9. 使用の記録(署名カウンターの更新)。0のまま、または厳密に増加するときだけ更新する(1文・行ロック)。戻り値: ok / counter / revoked
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.passkey_record_use(p_user text, p_id text, p_new_counter bigint, p_backed_up boolean, p_purpose text, p_sv integer, p_tfv integer, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  hit integer;
  cur record;
BEGIN
  IF p_purpose !~ '^[a-z_]{1,32}$' OR p_new_counter IS NULL OR p_new_counter < 0 OR p_new_counter > 4294967295 THEN
    RAISE EXCEPTION 'invalid passkey input' USING ERRCODE = '22023';
  END IF;
  SELECT x."isActive", x."sessionVersion", x."twoFactorVersion" INTO cur FROM public.users x WHERE x.id = p_user AND x."companyId" = c FOR UPDATE;
  IF NOT FOUND OR NOT cur."isActive" OR cur."sessionVersion" IS DISTINCT FROM p_sv OR cur."twoFactorVersion" IS DISTINCT FROM p_tfv THEN RETURN 'stale'; END IF;
  UPDATE public.admin_passkeys SET counter = p_new_counter, "backedUp" = p_backed_up, "lastUsedAt" = now_utc
    WHERE id = p_id AND "userId" = p_user AND "companyId" = c AND "revokedAt" IS NULL
      AND ((counter = 0 AND p_new_counter = 0) OR p_new_counter > counter);
  GET DIAGNOSTICS hit = ROW_COUNT;
  IF hit = 0 THEN
    IF EXISTS (SELECT 1 FROM public.admin_passkeys WHERE id = p_id AND "userId" = p_user AND "companyId" = c AND "revokedAt" IS NULL) THEN
      PERFORM app_auth._tf_audit(c, p_user, 'passkey_counter_rejected', 'purpose=' || p_purpose);
      RETURN 'counter';
    END IF;
    RETURN 'revoked';
  END IF;
  PERFORM app_auth._tf_audit(c, p_user, 'passkey_verified', 'purpose=' || p_purpose);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.passkey_record_use(text, text, bigint, boolean, text, integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.passkey_record_use(text, text, bigint, boolean, text, integer, integer, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 10. 失効。特権ロールは、最後の第二要素(他のパスキーも TOTP も残らない状態)にできない。戻り値: ok / not_found / last_factor / stale
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.passkey_revoke(p_user text, p_id text, p_sv integer, p_tfv integer, p_now timestamptz)
RETURNS TABLE (status text, "twoFactorVersion" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  u record;
  ver integer;
BEGIN
  SELECT x.role, x."isActive", x."sessionVersion", x."twoFactorVersion" INTO u FROM public.users x WHERE x.id = p_user AND x."companyId" = c FOR UPDATE;
  IF NOT FOUND OR NOT u."isActive" OR u."sessionVersion" <> p_sv OR u."twoFactorVersion" <> p_tfv THEN
    RETURN QUERY SELECT 'stale'::text, NULL::int;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.admin_passkeys WHERE id = p_id AND "userId" = p_user AND "companyId" = c AND "revokedAt" IS NULL) THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::int;
    RETURN;
  END IF;
  IF u.role IN ('manager', 'payroll') AND app_auth._pk_factor_count(c, p_user) <= 1 THEN
    RETURN QUERY SELECT 'last_factor'::text, NULL::int;
    RETURN;
  END IF;
  UPDATE public.admin_passkeys SET "revokedAt" = now_utc WHERE id = p_id AND "userId" = p_user AND "companyId" = c AND "revokedAt" IS NULL;
  UPDATE public.users x SET "twoFactorVersion" = x."twoFactorVersion" + 1, "updatedAt" = now_utc WHERE x.id = p_user AND x."companyId" = c
    RETURNING x."twoFactorVersion" INTO ver;
  PERFORM app_auth._tf_audit(c, p_user, 'passkey_revoked', 'role=' || u.role);
  RETURN QUERY SELECT 'ok'::text, ver;
END
$$;
REVOKE ALL ON FUNCTION app_auth.passkey_revoke(text, text, integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.passkey_revoke(text, text, integer, integer, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 11. 失敗の監査(資格情報・署名・チャレンジは渡さない。用途と分類だけ)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.passkey_record_failure(p_user text, p_purpose text, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
BEGIN
  IF p_purpose !~ '^[a-z_]{1,32}$' OR p_reason NOT IN ('no_challenge', 'verification', 'unknown_credential', 'counter', 'revoked', 'config', 'stale', 'not_allowed', 'limit', 'duplicate') THEN
    RAISE EXCEPTION 'invalid audit input' USING ERRCODE = '22023';
  END IF;
  PERFORM app_auth._tf_audit(c, p_user, 'passkey_verify_failed', 'purpose=' || p_purpose || ' reason=' || p_reason);
END
$$;
REVOKE ALL ON FUNCTION app_auth.passkey_record_failure(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.passkey_record_failure(text, text, text) TO talmo_app;

-- ---------------------------------------------------------------------
-- 12. 2FAの緊急解除(二者承認)でパスキーも消す。20261217000700 の変更関数と同じ内容に、パスキー・チャレンジの削除だけを足す
--     (戻すときは prisma/rollback の down が元の定義へ戻す)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_private.break_glass_mutate(
  p_company text, p_target text, p_action text, p_reason text, p_ticket text, p_operator text, p_nonce text, p_fp_a text, p_fp_b text, p_now timestamptz
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  event_id text := gen_random_uuid()::text;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_target AND "companyId" = p_company) THEN
    RAISE EXCEPTION 'target user not found in company' USING ERRCODE = '42501';
  END IF;
  -- reason / ticket / operator / 承認者の別・形式 / nonce の一意性は break_glass_events のCHECK・一意制約が強制する(違反なら全体を巻き戻す)
  INSERT INTO public.break_glass_events (id, "companyId", "targetUserId", action, reason, ticket, "approverAFingerprint", "approverBFingerprint", operator, "requestNonce", "createdAt")
  VALUES (event_id, p_company, p_target, p_action, p_reason, p_ticket, p_fp_a, p_fp_b, p_operator, p_nonce, now_utc);
  IF p_action = 'reset_two_factor' THEN
    DELETE FROM public.two_factor_recovery_codes WHERE "userId" = p_target AND "companyId" = p_company;
    DELETE FROM public.user_two_factor WHERE "userId" = p_target AND "companyId" = p_company;
    DELETE FROM public.admin_passkey_challenges WHERE "userId" = p_target AND "companyId" = p_company;
    DELETE FROM public.admin_passkeys WHERE "userId" = p_target AND "companyId" = p_company;
    UPDATE public.users SET "twoFactorVersion" = "twoFactorVersion" + 1, "sessionVersion" = "sessionVersion" + 1, "updatedAt" = now_utc
      WHERE id = p_target AND "companyId" = p_company;
  ELSE
    UPDATE public.users SET "sessionVersion" = "sessionVersion" + 1, "updatedAt" = now_utc WHERE id = p_target AND "companyId" = p_company;
  END IF;
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, p_company, NULL, 'break_glass_' || p_action, 'User', p_target, 'event=' || event_id || ' ticket=' || p_ticket);
  RETURN event_id;
END
$$;
REVOKE ALL ON FUNCTION app_private.break_glass_mutate(text, text, text, text, text, text, text, text, text, timestamptz) FROM PUBLIC;

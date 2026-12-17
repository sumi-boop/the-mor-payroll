-- TALMO: アプリ2FA(TOTP + 回復コード)・セッション失効用バージョン・break-glass 記録
-- 詳細: docs/TALMO_TWO_FACTOR_AUTH.md / docs/TALMO_BREAK_GLASS.md
-- 前提: 20261217000600_account_invitations_password_reset
--
-- 方針:
--   - TOTP秘密鍵は暗号文(v1.<nonce>.<tag>.<ciphertext>)だけを保存する。平文(base32)はCHECKで保存できない。鍵はPII用とは別(TALMO_TOTP_ENCRYPTION_KEY_V<n>)。
--   - 回復コードは「salt + scrypt hash」だけを保存する。各コードは一回限り(使用済み・失効済みは再利用不可)。
--   - 2FAの表は talmo_app に表権限を一切与えない。読み書きはすべて SECURITY DEFINER 関数経由で、
--     「検証済みの利用者コンテキスト(app_auth.current_user_id())が対象本人であること」をDBが確認する。
--     別の利用者・別法人のコンテキストからは、他人の2FAを読めない・変えられない。
--   - 試行回数の予約・TOTPの同一time step再利用拒否・回復コードの消費は、行ロック下の1文で原子的に行う(並行リクエストでも1回だけ成功)。
--   - users.sessionVersion / users.twoFactorVersion はセッション失効用。減らせない(トリガー)。パスワード・有効/無効・役割の変更では
--     sessionVersion が自動で増える(退職による無効化・パスワード再設定の完了も、この経路で全セッションが失効する)。
--   - break-glass(二者承認の緊急解除)は、DB管理ロールだけが登録する独立承認者2名のHMAC秘密(app_private。talmo_batch は読めない)をDB側で検証する関数 app_auth.break_glass_execute(talmo_batch のみ実行可。承認者2名未登録なら fail closed)と、追記専用の記録表 break_glass_events。通常のアプリ経路・画面には存在しない。

-- ---------------------------------------------------------------------
-- 1. users のセッション失効用バージョン
-- ---------------------------------------------------------------------
ALTER TABLE "users"
  ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "twoFactorVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "users" ADD CONSTRAINT "users_security_versions_check" CHECK ("sessionVersion" >= 0 AND "twoFactorVersion" >= 0);

CREATE FUNCTION app_guard.users_security_versions() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."sessionVersion" < OLD."sessionVersion" OR NEW."twoFactorVersion" < OLD."twoFactorVersion" THEN
    RAISE EXCEPTION 'security versions cannot decrease' USING ERRCODE = '23514';
  END IF;
  -- パスワード・有効/無効・役割が変わったら、明示がなくても既存セッションを失効させる
  IF (NEW."passwordHash" IS DISTINCT FROM OLD."passwordHash" OR NEW."isActive" IS DISTINCT FROM OLD."isActive" OR NEW.role IS DISTINCT FROM OLD.role)
     AND NEW."sessionVersion" = OLD."sessionVersion" THEN
    NEW."sessionVersion" := OLD."sessionVersion" + 1;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.users_security_versions() FROM PUBLIC;
CREATE TRIGGER trg_users_security_versions BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app_guard.users_security_versions();

-- ---------------------------------------------------------------------
-- 2. user_two_factor(利用者ごとに1行)
-- ---------------------------------------------------------------------
CREATE TABLE "user_two_factor" (
    "userId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "encryptedSecret" TEXT,
    "secretKeyVersion" INTEGER,
    "enabledAt" TIMESTAMP(3),
    "lastUsedStep" BIGINT,
    "pendingSecret" TEXT,
    "pendingKeyVersion" INTEGER,
    "pendingAt" TIMESTAMP(3),
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "lockedUntil" TIMESTAMP(3),
    "recoveryGeneration" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_two_factor_pkey" PRIMARY KEY ("userId"),
    -- 秘密鍵は暗号文だけ(平文のbase32は '.' を含まないため保存できない)。鍵版と対で持つ
    CONSTRAINT "user_two_factor_active_check" CHECK (
      ("encryptedSecret" IS NULL AND "secretKeyVersion" IS NULL AND "enabledAt" IS NULL AND "lastUsedStep" IS NULL)
      OR ("secretKeyVersion" >= 1 AND "enabledAt" IS NOT NULL AND length("encryptedSecret") BETWEEN 40 AND 400
          AND "encryptedSecret" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$')
    ),
    CONSTRAINT "user_two_factor_pending_check" CHECK (
      ("pendingSecret" IS NULL AND "pendingKeyVersion" IS NULL AND "pendingAt" IS NULL)
      OR ("pendingKeyVersion" >= 1 AND "pendingAt" IS NOT NULL AND length("pendingSecret") BETWEEN 40 AND 400
          AND "pendingSecret" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$')
    ),
    CONSTRAINT "user_two_factor_has_secret_check" CHECK ("encryptedSecret" IS NOT NULL OR "pendingSecret" IS NOT NULL),
    CONSTRAINT "user_two_factor_step_check" CHECK ("lastUsedStep" IS NULL OR "lastUsedStep" >= 0),
    CONSTRAINT "user_two_factor_attempts_check" CHECK ("failedAttempts" BETWEEN 0 AND 100000 AND "recoveryGeneration" >= 0)
);
CREATE INDEX "user_two_factor_companyId_idx" ON "user_two_factor"("companyId");
-- 利用者は同じ法人の行だけを指せる(別法人の利用者IDに結び付けられない)
ALTER TABLE "user_two_factor" ADD CONSTRAINT "user_two_factor_userId_companyId_fkey"
  FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE CASCADE ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- 3. two_factor_recovery_codes(回復コード。hashのみ)
-- ---------------------------------------------------------------------
CREATE TABLE "two_factor_recovery_codes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "salt" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "usedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "two_factor_recovery_codes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "two_factor_recovery_codes_salt_check" CHECK ("salt" ~ '^[0-9a-f]{32}$'),
    CONSTRAINT "two_factor_recovery_codes_hash_check" CHECK ("codeHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "two_factor_recovery_codes_terminal_check" CHECK (NOT ("usedAt" IS NOT NULL AND "revokedAt" IS NOT NULL)),
    CONSTRAINT "two_factor_recovery_codes_generation_check" CHECK ("generation" >= 1)
);
CREATE INDEX "two_factor_recovery_codes_companyId_userId_idx" ON "two_factor_recovery_codes"("companyId", "userId");
CREATE INDEX "two_factor_recovery_codes_open_idx" ON "two_factor_recovery_codes"("userId") WHERE "usedAt" IS NULL AND "revokedAt" IS NULL;
ALTER TABLE "two_factor_recovery_codes" ADD CONSTRAINT "two_factor_recovery_codes_userId_companyId_fkey"
  FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE CASCADE ON UPDATE RESTRICT;

-- 使用済み・失効済みの回復コードは変更できない(再利用・取消の取消を、所有者の更新も含めて拒否)。hash・saltも不変
CREATE FUNCTION app_guard.recovery_code_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."usedAt" IS NOT NULL OR OLD."revokedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a used or revoked recovery code cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW."codeHash" IS DISTINCT FROM OLD."codeHash" OR NEW."salt" IS DISTINCT FROM OLD."salt" THEN
    RAISE EXCEPTION 'a recovery code hash cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.recovery_code_guard() FROM PUBLIC;
CREATE TRIGGER trg_recovery_code_guard BEFORE UPDATE ON public.two_factor_recovery_codes FOR EACH ROW EXECUTE FUNCTION app_guard.recovery_code_guard();

-- ---------------------------------------------------------------------
-- 4. break_glass_events(追記専用。緊急解除の証跡)
-- ---------------------------------------------------------------------
CREATE TABLE "break_glass_events" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "ticket" TEXT NOT NULL,
    "approverAFingerprint" TEXT NOT NULL,
    "approverBFingerprint" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    -- 承認済みの依頼ごとの一意な値。同じ依頼(同じ承認)の再実行・使い回しを拒否する
    "requestNonce" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "break_glass_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "break_glass_events_nonce_check" CHECK ("requestNonce" ~ '^[0-9a-f]{32}$'),
    CONSTRAINT "break_glass_events_action_check" CHECK ("action" IN ('reset_two_factor', 'revoke_sessions')),
    CONSTRAINT "break_glass_events_reason_check" CHECK (length("reason") BETWEEN 10 AND 500),
    CONSTRAINT "break_glass_events_ticket_check" CHECK (length("ticket") BETWEEN 3 AND 64),
    CONSTRAINT "break_glass_events_operator_check" CHECK (length("operator") BETWEEN 1 AND 64),
    -- 二者承認: 別々の承認者の鍵指紋(SHA-256のhex)が2つ必要
    CONSTRAINT "break_glass_events_approvers_check" CHECK (
      "approverAFingerprint" ~ '^[0-9a-f]{64}$' AND "approverBFingerprint" ~ '^[0-9a-f]{64}$' AND "approverAFingerprint" <> "approverBFingerprint"
    )
);
CREATE UNIQUE INDEX "break_glass_events_requestNonce_key" ON "break_glass_events"("requestNonce");
CREATE INDEX "break_glass_events_companyId_createdAt_idx" ON "break_glass_events"("companyId", "createdAt" DESC);
ALTER TABLE "break_glass_events" ADD CONSTRAINT "break_glass_events_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION app_guard.append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '23514';
END
$$;
REVOKE ALL ON FUNCTION app_guard.append_only() FROM PUBLIC;
CREATE TRIGGER trg_append_only BEFORE UPDATE OR DELETE ON public.break_glass_events FOR EACH ROW EXECUTE FUNCTION app_guard.append_only();

-- 法人整合・RLS・権限(どのアプリ系ロールにも表権限を与えない。関数経由のみ)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_two_factor', 'two_factor_recovery_codes', 'break_glass_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (length("companyId") > 0)', t, t || '_company_nonempty');
    EXECUTE format('CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.%I FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change()', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM talmo_app', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM talmo_batch', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- 5. 内部ヘルパー: 呼び出し元が「p_user 本人の検証済みコンテキスト」であることを確認し、法人IDを返す
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth._tf_company(p_user text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
BEGIN
  IF p_user IS NULL OR c IS NULL OR app_auth.current_user_id() IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'two-factor operations require the user''s own verified tenant context' USING ERRCODE = '42501';
  END IF;
  RETURN c;
END
$$;
REVOKE ALL ON FUNCTION app_auth._tf_company(text) FROM PUBLIC;

CREATE FUNCTION app_auth._tf_audit(p_company text, p_user text, p_action text, p_detail text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, p_company, p_user, p_action, 'User', p_user, p_detail)
$$;
REVOKE ALL ON FUNCTION app_auth._tf_audit(text, text, text, text) FROM PUBLIC;

-- 回復コード(hash)の追加。p_hashes は [{"salt":"<32hex>","hash":"<64hex>"}, ...](8〜12件)。未使用の既存コードは先に失効させる
CREATE FUNCTION app_auth._tf_replace_recovery(p_company text, p_user text, p_hashes jsonb, p_now timestamp, p_generation integer) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  n integer;
BEGIN
  IF p_hashes IS NULL OR jsonb_typeof(p_hashes) <> 'array' THEN
    RAISE EXCEPTION 'recovery hashes must be an array' USING ERRCODE = '22023';
  END IF;
  n := jsonb_array_length(p_hashes);
  IF n < 8 OR n > 12 THEN
    RAISE EXCEPTION 'recovery code count out of range' USING ERRCODE = '22023';
  END IF;
  UPDATE public.two_factor_recovery_codes SET "revokedAt" = p_now
    WHERE "userId" = p_user AND "companyId" = p_company AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  INSERT INTO public.two_factor_recovery_codes (id, "userId", "companyId", generation, salt, "codeHash", "createdAt")
  SELECT gen_random_uuid()::text, p_user, p_company, p_generation, e ->> 'salt', e ->> 'hash', p_now
  FROM jsonb_array_elements(p_hashes) AS e;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION app_auth._tf_replace_recovery(text, text, jsonb, timestamp, integer) FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 6. 認証用の読取に 2FA の有無とセッション失効用バージョンを足す(戻り値の列が増えるため作り直す)
-- ---------------------------------------------------------------------
DROP FUNCTION app_auth.find_user_by_login(text);
DROP FUNCTION app_auth.find_user_by_id(text);

CREATE FUNCTION app_auth.find_user_by_login(p_login text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text,
               "sessionVersion" integer, "twoFactorVersion" integer, "twoFactorEnabled" boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT u.id, u."loginId", u.name, u."passwordHash", u.role, u."isActive", u."companyId", u."employeeId",
        u."sessionVersion", u."twoFactorVersion",
        EXISTS (SELECT 1 FROM public.user_two_factor f WHERE f."userId" = u.id AND f."companyId" = u."companyId" AND f."encryptedSecret" IS NOT NULL)
      FROM public.users u WHERE u."loginId" = p_login $$;

CREATE FUNCTION app_auth.find_user_by_id(p_id text)
RETURNS TABLE (id text, "loginId" text, name text, "passwordHash" text, role text, "isActive" boolean, "companyId" text, "employeeId" text,
               "sessionVersion" integer, "twoFactorVersion" integer, "twoFactorEnabled" boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT u.id, u."loginId", u.name, u."passwordHash", u.role, u."isActive", u."companyId", u."employeeId",
        u."sessionVersion", u."twoFactorVersion",
        EXISTS (SELECT 1 FROM public.user_two_factor f WHERE f."userId" = u.id AND f."companyId" = u."companyId" AND f."encryptedSecret" IS NOT NULL)
      FROM public.users u WHERE u.id = p_id $$;

REVOKE ALL ON FUNCTION app_auth.find_user_by_login(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_auth.find_user_by_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_login(text) TO talmo_app, talmo_batch;
GRANT EXECUTE ON FUNCTION app_auth.find_user_by_id(text) TO talmo_app, talmo_batch;

-- ---------------------------------------------------------------------
-- 7. 2FA の状態(本人のコンテキストの中で、暗号文を含めて返す。検証はアプリ側で行う)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.two_factor_status(p_user text, p_now timestamptz)
RETURNS TABLE (enabled boolean, "pendingFresh" boolean, "encryptedSecret" text, "secretKeyVersion" integer, "pendingSecret" text, "pendingKeyVersion" integer,
               "lastUsedStep" bigint, "lockedUntil" timestamp, "recoveryRemaining" integer, "enabledAt" timestamp)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  f record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
BEGIN
  SELECT * INTO f FROM public.user_two_factor WHERE "userId" = p_user AND "companyId" = c;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, NULL::text, NULL::int, NULL::text, NULL::int, NULL::bigint, NULL::timestamp, 0, NULL::timestamp;
    RETURN;
  END IF;
  RETURN QUERY SELECT
    f."encryptedSecret" IS NOT NULL,
    f."pendingSecret" IS NOT NULL AND f."pendingAt" > now_utc - interval '15 minutes',
    f."encryptedSecret", f."secretKeyVersion", f."pendingSecret", f."pendingKeyVersion",
    f."lastUsedStep", f."lockedUntil",
    (SELECT count(*)::int FROM public.two_factor_recovery_codes r WHERE r."userId" = p_user AND r."companyId" = c AND r."usedAt" IS NULL AND r."revokedAt" IS NULL),
    f."enabledAt";
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_status(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_status(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 8. 試行の予約(検証の前に必ず呼ぶ)。行ロック下で回数を数え、上限に達したらロックする。並行リクエストでも上限を超えて試行できない。
--    p_max 回目の試行までは通す。その試行の後は、成功しても失敗しても lockedUntil まで待機(成功時 two_factor_succeed がリセット)。
--    待機時間は 1分 → 2分 → 4分 ... 最大15分。最後の試行から24時間あくと回数は戻る。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.two_factor_begin_attempt(p_user text, p_now timestamptz, p_max integer)
RETURNS TABLE (status text, "lockedUntil" timestamp)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  f record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  n integer;
  lock_until timestamp := NULL;
BEGIN
  IF p_max IS NULL OR p_max < 1 OR p_max > 20 THEN
    RAISE EXCEPTION 'invalid attempt limit' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO f FROM public.user_two_factor WHERE "userId" = p_user AND "companyId" = c FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_row'::text, NULL::timestamp;
    RETURN;
  END IF;
  IF f."lockedUntil" IS NOT NULL AND f."lockedUntil" > now_utc THEN
    RETURN QUERY SELECT 'locked'::text, f."lockedUntil";
    RETURN;
  END IF;
  n := f."failedAttempts";
  IF f."lastAttemptAt" IS NULL OR f."lastAttemptAt" < now_utc - interval '24 hours' THEN n := 0; END IF;
  n := n + 1;
  IF n >= p_max THEN
    lock_until := now_utc + least(interval '15 minutes', interval '1 minute' * power(2, least(n - p_max, 10)));
  END IF;
  UPDATE public.user_two_factor SET "failedAttempts" = least(n, 100000), "lastAttemptAt" = now_utc, "lockedUntil" = lock_until, "updatedAt" = now_utc
    WHERE "userId" = p_user AND "companyId" = c;
  IF lock_until IS NOT NULL THEN
    PERFORM app_auth._tf_audit(c, p_user, 'two_factor_locked', 'attempts=' || n::text);
  END IF;
  RETURN QUERY SELECT 'ok'::text, NULL::timestamp;
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_begin_attempt(text, timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_begin_attempt(text, timestamptz, integer) TO talmo_app;

-- 失敗の監査(コード・秘密は渡さない。方式と用途だけ)
CREATE FUNCTION app_auth.two_factor_record_failure(p_user text, p_method text, p_purpose text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
BEGIN
  IF p_method NOT IN ('totp', 'recovery') OR p_purpose !~ '^[a-z_]{1,32}$' THEN
    RAISE EXCEPTION 'invalid audit input' USING ERRCODE = '22023';
  END IF;
  PERFORM app_auth._tf_audit(c, p_user, 'two_factor_verify_failed', 'method=' || p_method || ' purpose=' || p_purpose);
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_record_failure(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_record_failure(text, text, text) TO talmo_app;

-- ---------------------------------------------------------------------
-- 9. TOTP の成功確定: 同じ(またはそれより古い)time step の再利用を拒否する(リプレイ防止)。比較と更新は1文(行ロック)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.two_factor_succeed(p_user text, p_step bigint, p_purpose text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  hit integer;
BEGIN
  IF p_step IS NULL OR p_step < 0 OR p_purpose !~ '^[a-z_]{1,32}$' THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  UPDATE public.user_two_factor
    SET "lastUsedStep" = p_step, "failedAttempts" = 0, "lockedUntil" = NULL, "updatedAt" = now_utc
    WHERE "userId" = p_user AND "companyId" = c AND "encryptedSecret" IS NOT NULL
      AND ("lastUsedStep" IS NULL OR "lastUsedStep" < p_step);
  GET DIAGNOSTICS hit = ROW_COUNT;
  IF hit = 0 THEN
    IF EXISTS (SELECT 1 FROM public.user_two_factor WHERE "userId" = p_user AND "companyId" = c AND "encryptedSecret" IS NOT NULL) THEN
      RETURN 'replay';
    END IF;
    RETURN 'not_enabled';
  END IF;
  PERFORM app_auth._tf_audit(c, p_user, 'two_factor_verified', 'method=totp purpose=' || p_purpose);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_succeed(text, bigint, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_succeed(text, bigint, text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 10. 回復コード: 未使用の一覧(salt・hashだけ)/ 消費(原子的に一回限り)/ 再生成 / 全失効
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.two_factor_list_recovery(p_user text)
RETURNS TABLE (id text, salt text, "codeHash" text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
BEGIN
  RETURN QUERY SELECT r.id, r.salt, r."codeHash" FROM public.two_factor_recovery_codes r
    WHERE r."userId" = p_user AND r."companyId" = c AND r."usedAt" IS NULL AND r."revokedAt" IS NULL ORDER BY r."createdAt", r.id;
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_list_recovery(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_list_recovery(text) TO talmo_app;

CREATE FUNCTION app_auth.two_factor_use_recovery(p_user text, p_code_id text, p_purpose text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  hit integer;
  remaining integer;
BEGIN
  IF p_purpose !~ '^[a-z_]{1,32}$' THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  UPDATE public.two_factor_recovery_codes SET "usedAt" = now_utc
    WHERE id = p_code_id AND "userId" = p_user AND "companyId" = c AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  GET DIAGNOSTICS hit = ROW_COUNT;
  IF hit = 0 THEN RETURN 'used'; END IF;
  UPDATE public.user_two_factor SET "failedAttempts" = 0, "lockedUntil" = NULL, "updatedAt" = now_utc WHERE "userId" = p_user AND "companyId" = c;
  SELECT count(*)::int INTO remaining FROM public.two_factor_recovery_codes WHERE "userId" = p_user AND "companyId" = c AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  PERFORM app_auth._tf_audit(c, p_user, 'two_factor_recovery_used', 'purpose=' || p_purpose || ' remaining=' || remaining::text);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_use_recovery(text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_use_recovery(text, text, text, timestamptz) TO talmo_app;

CREATE FUNCTION app_auth.two_factor_regenerate_recovery(p_user text, p_hashes jsonb, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  gen integer;
BEGIN
  UPDATE public.user_two_factor SET "recoveryGeneration" = "recoveryGeneration" + 1, "updatedAt" = now_utc
    WHERE "userId" = p_user AND "companyId" = c AND "encryptedSecret" IS NOT NULL RETURNING "recoveryGeneration" INTO gen;
  IF gen IS NULL THEN RETURN 'not_enabled'; END IF;
  PERFORM app_auth._tf_replace_recovery(c, p_user, p_hashes, now_utc, gen);
  PERFORM app_auth._tf_audit(c, p_user, 'two_factor_recovery_regenerated', 'generation=' || gen::text);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_regenerate_recovery(text, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_regenerate_recovery(text, jsonb, timestamptz) TO talmo_app;

CREATE FUNCTION app_auth.two_factor_revoke_recovery(p_user text, p_now timestamptz) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  n integer;
BEGIN
  UPDATE public.two_factor_recovery_codes SET "revokedAt" = now_utc
    WHERE "userId" = p_user AND "companyId" = c AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM app_auth._tf_audit(c, p_user, 'two_factor_recovery_revoked_all', 'count=' || n::text);
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_revoke_recovery(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_revoke_recovery(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 11. 設定: 開始(保留中の暗号化秘密を置く)→ 確認(TOTP確認後に有効化・回復コード発行)→ 無効化(従業員のみ)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.two_factor_begin_setup(p_user text, p_encrypted text, p_key_version integer, p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  was_enabled boolean;
BEGIN
  INSERT INTO public.user_two_factor ("userId", "companyId", "pendingSecret", "pendingKeyVersion", "pendingAt", "createdAt", "updatedAt")
  VALUES (p_user, c, p_encrypted, p_key_version, now_utc, now_utc, now_utc)
  ON CONFLICT ("userId") DO UPDATE
    SET "pendingSecret" = EXCLUDED."pendingSecret", "pendingKeyVersion" = EXCLUDED."pendingKeyVersion", "pendingAt" = EXCLUDED."pendingAt", "updatedAt" = EXCLUDED."updatedAt";
  SELECT "encryptedSecret" IS NOT NULL INTO was_enabled FROM public.user_two_factor WHERE "userId" = p_user AND "companyId" = c;
  PERFORM app_auth._tf_audit(c, p_user, 'two_factor_setup_started', 'reset=' || was_enabled::text);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_begin_setup(text, text, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_begin_setup(text, text, integer, timestamptz) TO talmo_app;

CREATE FUNCTION app_auth.two_factor_confirm(p_user text, p_step bigint, p_hashes jsonb, p_now timestamptz)
RETURNS TABLE (status text, "twoFactorVersion" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  f record;
  gen integer;
  ver integer;
BEGIN
  IF p_step IS NULL OR p_step < 0 THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO f FROM public.user_two_factor WHERE "userId" = p_user AND "companyId" = c FOR UPDATE;
  IF NOT FOUND OR f."pendingSecret" IS NULL THEN
    RETURN QUERY SELECT 'no_pending'::text, NULL::int;
    RETURN;
  END IF;
  IF f."pendingAt" <= now_utc - interval '15 minutes' THEN
    RETURN QUERY SELECT 'expired'::text, NULL::int;
    RETURN;
  END IF;
  gen := f."recoveryGeneration" + 1;
  UPDATE public.user_two_factor SET
    "encryptedSecret" = f."pendingSecret", "secretKeyVersion" = f."pendingKeyVersion", "enabledAt" = now_utc, "lastUsedStep" = p_step,
    "pendingSecret" = NULL, "pendingKeyVersion" = NULL, "pendingAt" = NULL,
    "failedAttempts" = 0, "lockedUntil" = NULL, "lastAttemptAt" = NULL, "recoveryGeneration" = gen, "updatedAt" = now_utc
    WHERE "userId" = p_user AND "companyId" = c;
  PERFORM app_auth._tf_replace_recovery(c, p_user, p_hashes, now_utc, gen);
  UPDATE public.users u SET "twoFactorVersion" = u."twoFactorVersion" + 1, "updatedAt" = now_utc WHERE u.id = p_user AND u."companyId" = c
    RETURNING u."twoFactorVersion" INTO ver;
  PERFORM app_auth._tf_audit(c, p_user, CASE WHEN f."encryptedSecret" IS NULL THEN 'two_factor_enabled' ELSE 'two_factor_reset' END, 'generation=' || gen::text);
  RETURN QUERY SELECT 'ok'::text, ver;
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_confirm(text, bigint, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_confirm(text, bigint, jsonb, timestamptz) TO talmo_app;

CREATE FUNCTION app_auth.two_factor_disable(p_user text, p_now timestamptz)
RETURNS TABLE (status text, "twoFactorVersion" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth._tf_company(p_user);
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  r text;
  ver integer;
BEGIN
  SELECT role INTO r FROM public.users WHERE id = p_user AND "companyId" = c AND "isActive";
  IF r IS NULL THEN RAISE EXCEPTION 'unknown user' USING ERRCODE = '42501'; END IF;
  -- 店長・給与担当は2FA必須。無効化できない(再設定のみ)
  IF r IN ('manager', 'payroll') THEN
    RETURN QUERY SELECT 'required_by_role'::text, NULL::int;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_two_factor WHERE "userId" = p_user AND "companyId" = c AND "encryptedSecret" IS NOT NULL) THEN
    RETURN QUERY SELECT 'not_enabled'::text, NULL::int;
    RETURN;
  END IF;
  DELETE FROM public.two_factor_recovery_codes WHERE "userId" = p_user AND "companyId" = c;
  DELETE FROM public.user_two_factor WHERE "userId" = p_user AND "companyId" = c;
  UPDATE public.users u SET "twoFactorVersion" = u."twoFactorVersion" + 1, "updatedAt" = now_utc WHERE u.id = p_user AND u."companyId" = c
    RETURNING u."twoFactorVersion" INTO ver;
  PERFORM app_auth._tf_audit(c, p_user, 'two_factor_disabled', 'role=' || r);
  RETURN QUERY SELECT 'ok'::text, ver;
END
$$;
REVOKE ALL ON FUNCTION app_auth.two_factor_disable(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.two_factor_disable(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 12. break-glass(二者承認の緊急解除)。承認の検証はDB側(SECURITY DEFINER)で行う。
--     信頼の起点(trust anchor): app_private.break_glass_approver に、DB管理ロール(テーブル所有者)だけが事前登録した「独立した承認者のHMAC秘密」。
--       talmo_app / talmo_batch / PUBLIC にはこの表の権限がなく(app_private スキーマも USAGE なし)、秘密を読めない・登録できない・書き換えられない。
--     実行: talmo_batch が呼べるのは app_auth.break_glass_execute だけ。この関数が、
--       ① 有効な承認者が2名以上登録されていること(未登録なら fail closed) ② 別々の承認者2名であること
--       ③ 各承認者のHMAC-SHA256が、正規化した依頼(法人・対象利用者・操作・理由・チケット・実行者・nonce・期限)に一致すること
--       ④ 期限内(最長24時間)・nonce未使用(再実行不可) を検証してから、内部関数 app_private.break_glass_mutate を呼ぶ。
--     break_glass_mutate は誰にも EXECUTE を与えない(talmo_batch が直接呼べない)。時刻はDBの clock_timestamp() を使い、呼び出し側から受け取らない。
--     証跡: 追記専用の break_glass_events と法人の監査ログを同一トランザクションで残す。
--     注意: 登録した管理ロールの保有者は秘密を知る(承認者本人と管理ロール保有者が結託すれば偽造できる)。管理ロールと talmo_batch は別の担当が保管すること。
-- ---------------------------------------------------------------------
CREATE TABLE app_private.break_glass_approver (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
  secret      bytea NOT NULL CHECK (length(secret) = 32),
  fingerprint text  NOT NULL UNIQUE CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  active      boolean NOT NULL DEFAULT true,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT break_glass_approver_fp_check CHECK (fingerprint = encode(sha256(secret), 'hex'))
);
REVOKE ALL ON app_private.break_glass_approver FROM PUBLIC;
REVOKE ALL ON app_private.break_glass_approver FROM talmo_app, talmo_batch;

-- HMAC-SHA256(RFC 2104)。拡張(pgcrypto)に依存しない(マネージドPostgreSQLでの権限差を避ける)
CREATE FUNCTION app_private.hmac_sha256(p_key bytea, p_msg bytea) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog
AS $$
DECLARE
  k bytea := p_key;
  ipad bytea;
  opad bytea;
  i integer;
BEGIN
  IF length(k) > 64 THEN k := sha256(k); END IF;
  k := k || decode(repeat('00', 64 - length(k)), 'hex');
  ipad := k;
  opad := k;
  FOR i IN 0..63 LOOP
    ipad := set_byte(ipad, i, get_byte(k, i) # 54);
    opad := set_byte(opad, i, get_byte(k, i) # 92);
  END LOOP;
  RETURN sha256(opad || sha256(ipad || p_msg));
END
$$;
REVOKE ALL ON FUNCTION app_private.hmac_sha256(bytea, bytea) FROM PUBLIC;

-- 承認対象の正規化(CLIの scripts/lib/break-glass.ts の canonicalRequest と同一)
CREATE FUNCTION app_private.break_glass_canonical(
  p_company text, p_target text, p_action text, p_reason text, p_ticket text, p_operator text, p_nonce text, p_expires text
) RETURNS bytea
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT convert_to(
    'talmo-break-glass/v2' || E'\n' || p_company || E'\n' || p_target || E'\n' || p_action || E'\n' || p_reason || E'\n' ||
    p_ticket || E'\n' || p_operator || E'\n' || p_nonce || E'\n' || p_expires, 'UTF8')
$$;
REVOKE ALL ON FUNCTION app_private.break_glass_canonical(text, text, text, text, text, text, text, text) FROM PUBLIC;

-- 変更本体。誰にも EXECUTE を与えない(break_glass_execute の検証を通ったときだけ、同じ所有者の関数として呼ばれる)
CREATE FUNCTION app_private.break_glass_mutate(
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

-- talmo_batch が呼べる唯一の入口。承認(署名)をここで検証する
CREATE FUNCTION app_auth.break_glass_execute(
  p_company text, p_target text, p_action text, p_reason text, p_ticket text, p_operator text, p_nonce text, p_expires text,
  p_approver_a text, p_sig_a text, p_approver_b text, p_sig_b text
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_ts timestamptz := clock_timestamp();
  exp_ts timestamptz;
  canon bytea;
  a record;
  b record;
BEGIN
  -- 入力の形式(改行などを含めない。正規化の曖昧さを作らない)
  IF p_action NOT IN ('reset_two_factor', 'revoke_sessions')
     OR p_company !~ '^[A-Za-z0-9_-]{8,64}$' OR p_target !~ '^[A-Za-z0-9_-]{8,64}$'
     OR p_reason ~ '[[:cntrl:]]' OR length(p_reason) NOT BETWEEN 10 AND 500 OR p_ticket !~ '^[A-Za-z0-9._#-]{3,64}$'
     OR p_operator !~ '^[A-Za-z0-9._@-]{1,64}$' OR p_nonce !~ '^[0-9a-f]{32}$'
     OR p_expires !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
     OR p_sig_a !~ '^[0-9a-f]{64}$' OR p_sig_b !~ '^[0-9a-f]{64}$'
     OR p_approver_a !~ '^[a-z0-9][a-z0-9-]{2,31}$' OR p_approver_b !~ '^[a-z0-9][a-z0-9-]{2,31}$' THEN
    RAISE EXCEPTION 'invalid break-glass request' USING ERRCODE = '22023';
  END IF;
  BEGIN
    exp_ts := p_expires::timestamptz;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'invalid break-glass request' USING ERRCODE = '22023';
  END;
  IF exp_ts <= now_ts OR exp_ts > now_ts + interval '24 hours 1 minute' THEN
    RAISE EXCEPTION 'break-glass request expired or too long-lived' USING ERRCODE = '42501';
  END IF;
  -- fail closed: 有効な承認者が2名未満なら、何があっても実行できない
  IF (SELECT count(*) FROM app_private.break_glass_approver WHERE active) < 2 THEN
    RAISE EXCEPTION 'break-glass is disabled: fewer than two approvers are registered' USING ERRCODE = '42501';
  END IF;
  IF p_approver_a = p_approver_b THEN
    RAISE EXCEPTION 'two distinct approvers are required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO a FROM app_private.break_glass_approver WHERE id = p_approver_a AND active;
  SELECT * INTO b FROM app_private.break_glass_approver WHERE id = p_approver_b AND active;
  IF a.id IS NULL OR b.id IS NULL OR a.fingerprint = b.fingerprint THEN
    RAISE EXCEPTION 'approver is not registered' USING ERRCODE = '42501';
  END IF;
  canon := app_private.break_glass_canonical(p_company, p_target, p_action, p_reason, p_ticket, p_operator, p_nonce, p_expires);
  IF encode(app_private.hmac_sha256(a.secret, canon), 'hex') <> p_sig_a OR encode(app_private.hmac_sha256(b.secret, canon), 'hex') <> p_sig_b THEN
    RAISE EXCEPTION 'approval signature mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN app_private.break_glass_mutate(p_company, p_target, p_action, p_reason, p_ticket, p_operator, p_nonce, a.fingerprint, b.fingerprint, now_ts);
END
$$;
REVOKE ALL ON FUNCTION app_auth.break_glass_execute(text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.break_glass_execute(text, text, text, text, text, text, text, text, text, text, text, text) TO talmo_batch;

-- ---------------------------------------------------------------------
-- 13. 最小権限の再点検(DB接続制限の準備。docs/TALMO_DB_ACCESS_HARDENING_RUNBOOK.md §2)
--     talmo_app: アプリが実際に行を削除する表(祝日・給与明細行の再計算・シフト割当・必要人数)以外は DELETE を持たない。
--                勤怠・確定済みの給与期間・変更履歴・打刻などは、アプリの不具合・乗っ取りでも消せない。
--     talmo_batch: 監査ログを UPDATE できない(追記専用。バッチも改ざん不可)。
-- ---------------------------------------------------------------------
REVOKE DELETE ON public.attendance_closes, public.attendance_corrections, public.attendance_records, public.deduction_decisions,
  public.employee_stores, public.fixed_shifts, public.monthly_overtime_inputs, public.pay_rules, public.pay_terms, public.payroll_runs,
  public.shift_change_logs, public.shift_periods, public.shift_preferences, public.shift_publications, public.store_managers, public.time_events
  FROM talmo_app;
REVOKE UPDATE ON public.audit_logs FROM talmo_batch;

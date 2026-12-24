-- ロールバック: 店長・給与担当のパスキー(admin_passkeys / admin_passkey_challenges と app_auth.passkey_* の関数)を取り除く。
-- 順序: 本ファイル → 20261224000200 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261224000400_admin_passkeys` で履歴を戻す。
-- 注意:
--   - 登録済みのパスキー(公開鍵・カウンター)は失われる。パスキーだけを第二要素にしていた店長・給与担当は、ロールバック後は
--     「2段階認証が未設定」と判定され(fail closed)、認証アプリ(TOTP)を設定するまで業務に進めない。実行前に対象者を確認すること。
--   - 同時にアプリも旧版(本migration以前)へ戻すこと(新しいアプリは passkey_* 関数と find_user_by_* の追加列を前提にする)。
--   - 2FAの緊急解除の変更関数は、20261217000700 の定義へ戻す(パスキーは削除対象でなくなるが、表ごと無くなる)。
-- 2回流しても失敗しない(IF EXISTS)。
DO $rollback$
BEGIN
  IF to_regprocedure('app_private.break_glass_mutate(text, text, text, text, text, text, text, text, text, timestamptz)') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION app_private.break_glass_mutate(
        p_company text, p_target text, p_action text, p_reason text, p_ticket text, p_operator text, p_nonce text, p_fp_a text, p_fp_b text, p_now timestamptz
      ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
      AS $body$
      DECLARE
        event_id text := gen_random_uuid()::text;
        now_utc timestamp := (p_now AT TIME ZONE 'UTC');
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_target AND "companyId" = p_company) THEN
          RAISE EXCEPTION 'target user not found in company' USING ERRCODE = '42501';
        END IF;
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
      $body$
    $fn$;
  END IF;
END
$rollback$;

DROP FUNCTION IF EXISTS app_auth.passkey_record_failure(text, text, text);
DROP FUNCTION IF EXISTS app_auth.passkey_revoke(text, text, integer, integer, timestamptz);
DROP FUNCTION IF EXISTS app_auth.passkey_record_use(text, text, bigint, boolean, text, integer, integer, timestamptz);
DROP FUNCTION IF EXISTS app_auth.passkey_add(text, text, text, bytea, bigint, text[], text, boolean, text, text, integer, integer, timestamptz);
DROP FUNCTION IF EXISTS app_auth.passkey_consume(text, text, text, integer, integer, timestamptz);
DROP FUNCTION IF EXISTS app_auth.passkey_begin(text, text, text, text, bigint, text, integer, integer, timestamptz);
DROP FUNCTION IF EXISTS app_auth.passkey_list(text);

-- 認証用の読取を、20261217000700 の列構成(TOTP の有無だけ)へ戻す
DROP FUNCTION IF EXISTS app_auth.find_user_by_login(text);
DROP FUNCTION IF EXISTS app_auth.find_user_by_id(text);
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

DROP FUNCTION IF EXISTS app_auth._pk_factor_count(text, text);
DROP TABLE IF EXISTS public.admin_passkey_challenges;
DROP TABLE IF EXISTS public.admin_passkeys;
DROP FUNCTION IF EXISTS app_guard.admin_passkey_challenge_guard();
DROP FUNCTION IF EXISTS app_guard.admin_passkey_guard();

-- ログイン中の本人が、自分の認証用連絡先(user_contacts)宛てにパスワード再設定リンクを申請する(個人ページの「パスワード変更」)。
-- 既存の再設定の仕組み(password_reset_tokens・app_notify._enqueue_secret_mail・complete_password_reset)をそのまま使う。新しい表は作らない。
--   - 対象は「いまのDBセッションの本人」だけ(app_auth.current_user_id / current_company_id)。ログインID・宛先の入力は受け取らない。
--   - 宛先はメール配信時に user_contacts から引く(本人の認証用メール)。プロフィールの自己申告メールとは無関係。
--   - 返り値: ok_mail | no_contact | rate_limited | admin_link_active | inactive | forbidden
--       ok_mail           … トークンを作り、メールをoutboxに積んだ(=キュー受付。送信完了ではない)
--       no_contact        … 認証用メール(user_contacts)が無い(何も作らない)
--       rate_limited      … 本人申請(origin=self)が1時間に3回に達している(何も作らない)
--       admin_link_active … 管理者が発行した有効なリンクがある(それを無効にしない。何も作らない)
--   - 自分の有効な申請リンク(origin=self)は失効させて再発行する(旧リンクは使えなくなる。旧メールの未送信分も取り消す)。
CREATE FUNCTION app_auth.request_own_password_reset(
  p_id text, p_hash text, p_now timestamptz, p_subject text, p_body text, p_cipher text, p_cipher_kv integer
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  t record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  exp timestamp := (p_now AT TIME ZONE 'UTC') + interval '30 minutes';
  old_ids text[];
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO t FROM public.users WHERE id = u AND "companyId" = c FOR UPDATE;
  IF NOT FOUND THEN RETURN 'forbidden'; END IF;
  IF NOT t."isActive" OR (t."employeeId" IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.employees e WHERE e.id = t."employeeId" AND e."companyId" = c AND e.status = 'resigned')) THEN
    RETURN 'inactive';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_contacts WHERE "userId" = t.id AND "companyId" = c) THEN RETURN 'no_contact'; END IF;
  IF p_cipher IS NULL THEN RAISE EXCEPTION 'secret link is required' USING ERRCODE = '22023'; END IF;
  IF (SELECT count(*) FROM public.password_reset_tokens WHERE "userId" = t.id AND "companyId" = c AND origin = 'self' AND "createdAt" > now_utc - interval '1 hour') >= 3 THEN
    RETURN 'rate_limited';
  END IF;
  IF EXISTS (SELECT 1 FROM public.password_reset_tokens
             WHERE "userId" = t.id AND "companyId" = c AND origin = 'admin' AND "usedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > now_utc) THEN
    RETURN 'admin_link_active';
  END IF;

  SELECT COALESCE(array_agg(id), ARRAY[]::text[]) INTO old_ids FROM public.password_reset_tokens
    WHERE "userId" = t.id AND "companyId" = c AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  UPDATE public.password_reset_tokens SET "revokedAt" = now_utc, "revokeReason" = 'reissued' WHERE id = ANY (old_ids);
  PERFORM app_notify._cancel_secret_mail(c, 'password_reset', old_ids);

  INSERT INTO public.password_reset_tokens (id, "companyId", "userId", "tokenHash", origin, "createdAt", "expiresAt")
  VALUES (p_id, c, t.id, p_hash, 'self', now_utc, exp);
  PERFORM app_notify._enqueue_secret_mail(c, 'password_reset', t.id, t."employeeId", 'password_reset', p_id, p_subject, p_body, p_cipher, p_cipher_kv, exp);
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, t.id, 'password_reset_request', 'User', t.id, 'tokenId=' || p_id || ' via=account_page');
  RETURN 'ok_mail';
END
$$;
REVOKE ALL ON FUNCTION app_auth.request_own_password_reset(text, text, timestamptz, text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.request_own_password_reset(text, text, timestamptz, text, text, text, integer) TO talmo_app;

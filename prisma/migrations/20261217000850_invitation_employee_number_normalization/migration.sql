-- 招待の受諾(app_auth.accept_invitation)の従業員番号の照合を、入力側と等価に正規化する。
-- 不具合: アプリ(src/lib/auth/accountFlows.ts normalizeVerifier)は入力を NFKC・trim して渡すが、DB側は保存値を
--         未正規化(lower(btrim) のみ)で比較していたため、全角で保存された番号(例「１」)の従業員は半角「1」で登録できなかった。
-- 対応: 保存値・入力の両側に同じ正規化(NFKC → 前後の空白除去 → lower)を適用する。関数だけを差し替える。
--   - 従業員レコード・招待・その他のデータは書き換えない(DDL は CREATE OR REPLACE のみ。署名・権限・SECURITY DEFINER・search_path は同じ)
--   - 本人確認の要否(生年月日 → 従業員番号 → なし)、失敗5回での失効、行ロック、失効・使用済み判定、権限は変更しない
--   - 20261217000600 の定義との差は、従業員番号を比較する1文(下記 ★)だけ
-- 公開済みの 20261217000600 は編集しない(checksum が変わるため)。
CREATE OR REPLACE FUNCTION app_auth.accept_invitation(
  p_hash text, p_now timestamptz, p_verifier text, p_login_id text, p_password_hash text, p_user_id text, p_email_notify boolean
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  i record;
  e record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  ok boolean;
  mailed boolean;
BEGIN
  SELECT * INTO i FROM public.account_invitations WHERE "tokenHash" = p_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  IF i."acceptedAt" IS NOT NULL THEN RETURN 'used'; END IF;
  IF i."revokedAt" IS NOT NULL THEN RETURN CASE WHEN i."revokeReason" = 'locked' THEN 'locked' ELSE 'revoked' END; END IF;
  SELECT * INTO e FROM public.employees WHERE id = i."employeeId" AND "companyId" = i."companyId" FOR UPDATE;
  IF NOT FOUND OR e.status <> 'active' OR EXISTS (SELECT 1 FROM public.users WHERE "employeeId" = e.id AND "companyId" = e."companyId") THEN RETURN 'revoked'; END IF;
  IF i."expiresAt" <= now_utc THEN RETURN 'expired'; END IF;

  -- 本人確認
  IF e."birthDate" IS NOT NULL THEN
    ok := to_char(e."birthDate", 'YYYY-MM-DD') = COALESCE(p_verifier, '');
  ELSIF COALESCE(btrim(e."employeeNumber"), '') <> '' THEN
    -- ★ 両側を NFKC → 前後の空白除去 → lower に揃える(アプリ側の NFKC・trim と等価)
    ok := lower(regexp_replace(normalize(e."employeeNumber", NFKC), '^\s+|\s+$', '', 'g'))
        = lower(regexp_replace(normalize(COALESCE(p_verifier, ''), NFKC), '^\s+|\s+$', '', 'g'));
  ELSE
    ok := true;
  END IF;
  IF NOT ok THEN
    UPDATE public.account_invitations SET "failedAttempts" = i."failedAttempts" + 1,
      "revokedAt" = CASE WHEN i."failedAttempts" + 1 >= 5 THEN now_utc END,
      "revokeReason" = CASE WHEN i."failedAttempts" + 1 >= 5 THEN 'locked' END
    WHERE id = i.id;
    IF i."failedAttempts" + 1 >= 5 THEN
      PERFORM app_notify._cancel_secret_mail(i."companyId", 'account_invitation', ARRAY[i.id]);
      INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
      VALUES (gen_random_uuid()::text, i."companyId", NULL, 'invitation_locked', 'AccountInvitation', i.id, 'verification failed 5 times');
      RETURN 'locked';
    END IF;
    RETURN 'verify_failed';
  END IF;

  IF EXISTS (SELECT 1 FROM public.users WHERE lower("loginId") = lower(p_login_id)) OR EXISTS (SELECT 1 FROM legacy.users WHERE lower("loginId") = lower(p_login_id)) THEN
    RETURN 'login_taken';
  END IF;

  mailed := i."emailRegistered" AND EXISTS (
    SELECT 1 FROM public.notification_deliveries d
    WHERE d."companyId" = i."companyId" AND d."refKind" = 'account_invitation' AND d."refId" = i.id AND d.status = 'sent'
  );

  BEGIN
    INSERT INTO public.users (id, "loginId", name, "passwordHash", role, "isActive", "companyId", "employeeId", "updatedAt")
    VALUES (p_user_id, p_login_id, e.name, p_password_hash, i.role, true, i."companyId", e.id, now_utc);
  EXCEPTION WHEN unique_violation THEN
    RETURN 'login_taken';
  END;

  IF i."encryptedEmail" IS NOT NULL THEN
    INSERT INTO public.user_contacts (id, "companyId", "userId", "employeeId", "encryptedEmail", "keyVersion", "emailVerifiedAt")
    VALUES (gen_random_uuid()::text, i."companyId", p_user_id, e.id, i."encryptedEmail", i."emailKeyVersion", CASE WHEN mailed THEN now_utc END);
    IF p_email_notify THEN
      INSERT INTO public.notification_preferences (id, "companyId", "userId", type, "emailEnabled")
      SELECT gen_random_uuid()::text, i."companyId", p_user_id, t, true
      FROM unnest(ARRAY['shift_recruit_open', 'shift_deadline_reminder', 'shift_deadline_closed', 'shift_published', 'shift_changed', 'correction_decided', 'payslip_published']) AS t;
    END IF;
  END IF;

  UPDATE public.account_invitations SET "acceptedAt" = now_utc, "acceptedUserId" = p_user_id WHERE id = i.id;
  -- 他の有効な招待(通常は無い)を失効し、キュー中の招待メールを取消す
  UPDATE public.account_invitations SET "revokedAt" = now_utc, "revokeReason" = 'accepted_elsewhere'
    WHERE "employeeId" = e.id AND "companyId" = e."companyId" AND id <> i.id AND "acceptedAt" IS NULL AND "revokedAt" IS NULL;
  PERFORM app_notify._cancel_secret_mail(i."companyId", 'account_invitation',
    (SELECT COALESCE(array_agg(id), ARRAY[]::text[]) FROM public.account_invitations WHERE "employeeId" = e.id AND "companyId" = e."companyId"));
  -- 受諾した利用者の未使用の再設定トークンは作られていないが、念のため全て失効
  UPDATE public.password_reset_tokens SET "revokedAt" = now_utc, "revokeReason" = 'used_elsewhere'
    WHERE "userId" = p_user_id AND "companyId" = i."companyId" AND "usedAt" IS NULL AND "revokedAt" IS NULL;

  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, i."companyId", p_user_id, 'account_register', 'User', p_user_id,
          'invitationId=' || i.id || ' role=' || i.role || ' emailVerified=' || mailed);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.accept_invitation(text, timestamptz, text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.accept_invitation(text, timestamptz, text, text, text, text, boolean) TO talmo_app;

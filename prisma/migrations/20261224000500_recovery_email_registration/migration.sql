-- TALMO: 個人ページから、連絡先(プロフィール)と認証用(パスワード再設定)の兼用メールアドレスを、確認リンクつきで登録・変更する。
-- 前提: 20261224000400_admin_passkeys(および 20261217000500 通知outbox / 20261217000600 招待・再設定 / 20261217001100 本人宛て再設定)
--
-- 方針:
--   - 新しい表 recovery_email_proposals は「確認待ちの申請」(1利用者につき有効な申請は1件)。表権限・ポリシーはどのロールにも無く(RLSは有効)、
--     読み書きはすべて SECURITY DEFINER の DB関数。対象は「いまのDBセッションの本人」(app_auth.current_user_id / current_company_id)だけ。
--   - 確認トークンは SHA-256 の hash だけを保存。提案されたメールアドレスは AES-256-GCM で暗号化した暗号文だけ(AADは user_contacts と同じ「法人・従業員」)。
--     確認メールの秘密リンクも暗号化した一時保管(notification_deliveries.secretPayload。送信・失効・取消で消える)。平文はDB・ログ・監査ログに出さない。
--   - 申請は30分で失効・1回限り。新しい申請は古い申請を失効させる(同時申請は利用者の行ロックで直列化)。
--   - 確認(consume)は、申請の行・利用者の行をロックして原子的に行う。確認できるのは申請した本人だけ(別利用者・別法人は「無効」)。
--     申請時の users.sessionVersion / twoFactorVersion と一致し、利用者・従業員が有効なままのときだけ有効
--     (パスワード変更・役割変更・無効化・退職・2FAの変更があれば、確認は拒否され申請は失効する)。
--   - 確認が成功すると、同じトランザクションで user_contacts(認証用の宛先)を新しいアドレスに置き換えて確認済みにし、
--     旧アドレスに向けて発行済みの(未使用の)パスワード再設定リンクをすべて失効させ、送信待ちの旧再設定メールを取り消す。
--     旧アドレスは、確認が成功するまで認証用の宛先のまま(未確認の新アドレスには何も送らない)。
--   - 確認メールの宛先は、申請の行の暗号化アドレスだけ(claim_deliveries を、この種別に限り申請の行から引くよう差し替える。
--     申請が有効でなくなれば宛先なし=送らない)。
--   - プロフィールのメール(暗号化された個人情報の中)の更新は、アプリが同じトランザクションで行う(暗号鍵はアプリだけが持つ)。
--     user_contacts."profileLinkedAt" は「この宛先がプロフィールの連絡先と兼用になった時刻」。未設定の人・既存の連絡先は何も変わらない。

BEGIN;

-- ---------------------------------------------------------------------
-- 1. 既存の表・制約の拡張(既存の行は変更しない)
-- ---------------------------------------------------------------------
ALTER TABLE "user_contacts" ADD COLUMN "profileLinkedAt" TIMESTAMP(3);
GRANT SELECT ("profileLinkedAt") ON public.user_contacts TO talmo_app;

ALTER TABLE "notification_deliveries" DROP CONSTRAINT "notification_deliveries_kind_check";
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_kind_check" CHECK ("kind" IN (
  'shift_recruit_open', 'shift_deadline_reminder', 'shift_deadline_closed', 'shift_published', 'shift_changed',
  'correction_decided', 'payslip_published', 'security_password_changed', 'account_invitation', 'password_reset', 'recovery_email_confirm'
));

ALTER TABLE "password_reset_tokens" DROP CONSTRAINT "password_reset_tokens_revoke_reason_check";
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_revoke_reason_check" CHECK (
  ("revokedAt" IS NULL AND "revokeReason" IS NULL)
  OR ("revokedAt" IS NOT NULL AND "revokeReason" IN ('revoked', 'reissued', 'used_elsewhere', 'deactivated', 'recovery_email_changed'))
);

-- ---------------------------------------------------------------------
-- 2. recovery_email_proposals
-- ---------------------------------------------------------------------
CREATE TABLE "recovery_email_proposals" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "encryptedEmail" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "sessionVersion" INTEGER NOT NULL,
    "twoFactorVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokeReason" TEXT,

    CONSTRAINT "recovery_email_proposals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recovery_email_proposals_company_nonempty" CHECK (length("companyId") > 0),
    CONSTRAINT "recovery_email_proposals_token_hash_check" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "recovery_email_proposals_key_version_check" CHECK ("keyVersion" >= 1),
    CONSTRAINT "recovery_email_proposals_payload_format_check" CHECK (
      length("encryptedEmail") BETWEEN 40 AND 2000
      AND "encryptedEmail" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$'
    ),
    CONSTRAINT "recovery_email_proposals_versions_check" CHECK ("sessionVersion" >= 0 AND "twoFactorVersion" >= 0),
    CONSTRAINT "recovery_email_proposals_expiry_check" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '30 minutes'),
    CONSTRAINT "recovery_email_proposals_terminal_check" CHECK (NOT ("confirmedAt" IS NOT NULL AND "revokedAt" IS NOT NULL)),
    CONSTRAINT "recovery_email_proposals_revoke_reason_check" CHECK (
      ("revokedAt" IS NULL AND "revokeReason" IS NULL)
      OR ("revokedAt" IS NOT NULL AND "revokeReason" IN ('superseded', 'cancelled', 'credentials_changed', 'inactive', 'expired'))
    )
);
CREATE UNIQUE INDEX "recovery_email_proposals_tokenHash_key" ON "recovery_email_proposals"("tokenHash");
CREATE INDEX "recovery_email_proposals_userId_companyId_createdAt_idx" ON "recovery_email_proposals"("userId", "companyId", "createdAt" DESC);
CREATE INDEX "recovery_email_proposals_companyId_idx" ON "recovery_email_proposals"("companyId");
-- 有効(未確認・未取消)な申請は利用者ごとに1件
CREATE UNIQUE INDEX "recovery_email_proposals_one_open_per_user" ON "recovery_email_proposals"("userId") WHERE "confirmedAt" IS NULL AND "revokedAt" IS NULL;
ALTER TABLE "recovery_email_proposals" ADD CONSTRAINT "recovery_email_proposals_userId_companyId_fkey" FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "recovery_email_proposals" ADD CONSTRAINT "recovery_email_proposals_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.recovery_email_proposals FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();

-- 確認済み・取消済みの申請は変更できない。トークンhash・暗号化アドレス・対象(利用者・従業員)・版は不変
CREATE FUNCTION app_guard.recovery_email_proposal_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."confirmedAt" IS NOT NULL OR OLD."revokedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a confirmed or revoked proposal cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW."tokenHash" IS DISTINCT FROM OLD."tokenHash" OR NEW."encryptedEmail" IS DISTINCT FROM OLD."encryptedEmail"
     OR NEW."keyVersion" IS DISTINCT FROM OLD."keyVersion" OR NEW."userId" IS DISTINCT FROM OLD."userId"
     OR NEW."employeeId" IS DISTINCT FROM OLD."employeeId" OR NEW."sessionVersion" IS DISTINCT FROM OLD."sessionVersion"
     OR NEW."twoFactorVersion" IS DISTINCT FROM OLD."twoFactorVersion" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    RAISE EXCEPTION 'a proposal is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.recovery_email_proposal_guard() FROM PUBLIC;
CREATE TRIGGER trg_recovery_email_proposal_guard BEFORE UPDATE ON public.recovery_email_proposals
  FOR EACH ROW EXECUTE FUNCTION app_guard.recovery_email_proposal_guard();

ALTER TABLE public.recovery_email_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.recovery_email_proposals FROM PUBLIC;
REVOKE ALL ON public.recovery_email_proposals FROM talmo_app;
REVOKE ALL ON public.recovery_email_proposals FROM talmo_batch;

-- ---------------------------------------------------------------------
-- 3. 送信ワーカー: 確認メールの宛先は「有効な申請の行の暗号化アドレス」だけ(user_contacts にはフォールバックしない)
--    claim_deliveries(20261217000500)の差し替え。ほかの種別の動作は変えない。
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_notify.claim_deliveries(p_now timestamptz, p_limit integer)
RETURNS TABLE (
  id text, "companyId" text, kind text, subject text, "bodyText" text, "linkPath" text,
  "secretPayload" text, "secretKeyVersion" integer, "refId" text, "employeeId" text, "encryptedEmail" text, "emailKeyVersion" integer, attempts integer
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
BEGIN
  -- 期限切れ(秘密リンクは同時に消す)
  UPDATE public.notification_deliveries d SET status = 'expired', "blockedReason" = NULL, "secretPayload" = NULL, "secretKeyVersion" = NULL, "lockedAt" = NULL
  WHERE d.channel = 'email' AND d.status IN ('queued', 'blocked', 'sending') AND d."expiresAt" <= now_utc;

  RETURN QUERY
  WITH picked AS (
    SELECT d.id AS pid FROM public.notification_deliveries d
    WHERE d.channel = 'email'
      AND ((d.status = 'queued' AND d."nextAttemptAt" <= now_utc)
           OR (d.status = 'sending' AND d."lockedAt" <= now_utc - interval '10 minutes'))
    ORDER BY d."nextAttemptAt", d.id
    LIMIT GREATEST(LEAST(p_limit, 100), 1)
    FOR UPDATE SKIP LOCKED
  ), upd AS (
    UPDATE public.notification_deliveries d
    SET status = 'sending', "lockedAt" = now_utc, attempts = d.attempts + 1
    FROM picked WHERE d.id = picked.pid
    RETURNING d.id, d."companyId", d.kind, d.subject, d."bodyText", d."notificationId", d."secretPayload", d."secretKeyVersion",
              d."recipientUserId", d."recipientEmployeeId", d."refKind", d."refId", d.attempts
  )
  SELECT upd.id, upd."companyId", upd.kind, upd.subject, upd."bodyText", n."linkPath", upd."secretPayload", upd."secretKeyVersion", upd."refId",
         COALESCE(upd."recipientEmployeeId", c."employeeId"),
         CASE WHEN upd.kind = 'recovery_email_confirm' THEN rp."encryptedEmail" ELSE COALESCE(c."encryptedEmail", i."encryptedEmail") END,
         CASE WHEN upd.kind = 'recovery_email_confirm' THEN rp."keyVersion" ELSE COALESCE(c."keyVersion", i."emailKeyVersion") END,
         upd.attempts
  FROM upd
  LEFT JOIN public.notifications n ON n.id = upd."notificationId" AND n."companyId" = upd."companyId"
  LEFT JOIN public.user_contacts c ON c."userId" = upd."recipientUserId" AND c."companyId" = upd."companyId" AND upd.kind <> 'recovery_email_confirm'
  LEFT JOIN public.account_invitations i ON i.id = upd."refId" AND upd."refKind" = 'account_invitation' AND i."companyId" = upd."companyId"
  -- 確認メール: 申請が未確認・未取消・期限内で、受信者・従業員が申請と一致するときだけ宛先が引ける
  LEFT JOIN public.recovery_email_proposals rp ON upd.kind = 'recovery_email_confirm' AND upd."refKind" = 'recovery_email'
        AND rp.id = upd."refId" AND rp."companyId" = upd."companyId" AND rp."userId" = upd."recipientUserId" AND rp."employeeId" = upd."recipientEmployeeId"
        AND rp."confirmedAt" IS NULL AND rp."revokedAt" IS NULL AND rp."expiresAt" > now_utc;
END
$$;
REVOKE ALL ON FUNCTION app_notify.claim_deliveries(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.claim_deliveries(timestamptz, integer) TO talmo_app;

-- 失敗・保留の再試行(給与担当)。秘密リンクが消えたもの(招待・再設定・確認メール)は戻せない
CREATE OR REPLACE FUNCTION app_notify.retry_delivery(p_id text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  d record;
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = u AND "companyId" = c AND "isActive" AND role = 'payroll') THEN
    RAISE EXCEPTION 'payroll role is required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO d FROM public.notification_deliveries WHERE id = p_id AND "companyId" = c AND channel = 'email' FOR UPDATE;
  IF NOT FOUND OR d.status NOT IN ('failed', 'blocked') OR d."expiresAt" <= CURRENT_TIMESTAMP THEN RETURN false; END IF;
  IF d.kind IN ('account_invitation', 'password_reset', 'recovery_email_confirm') AND d."secretPayload" IS NULL THEN RETURN false; END IF;
  UPDATE public.notification_deliveries
  SET status = 'queued', "blockedReason" = NULL, attempts = 0, "nextAttemptAt" = CURRENT_TIMESTAMP, "lastErrorCode" = NULL
  WHERE id = p_id;
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'notification_retry', 'NotificationDelivery', p_id, 'kind=' || d.kind);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION app_notify.retry_delivery(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.retry_delivery(text) TO talmo_app;

-- 退職: 未確認の申請も失効し、確認メールを取り消す(退職・無効化の既存の動作は変えない)
CREATE OR REPLACE FUNCTION app_guard.resign_deactivates_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status = 'resigned' AND OLD.status IS DISTINCT FROM 'resigned' THEN
    UPDATE public.users SET "isActive" = false WHERE "employeeId" = NEW.id AND "companyId" = NEW."companyId" AND "isActive";
    UPDATE public.account_invitations SET "revokedAt" = CURRENT_TIMESTAMP, "revokeReason" = 'resigned'
      WHERE "employeeId" = NEW.id AND "companyId" = NEW."companyId" AND "acceptedAt" IS NULL AND "revokedAt" IS NULL;
    UPDATE public.password_reset_tokens t SET "revokedAt" = CURRENT_TIMESTAMP, "revokeReason" = 'deactivated'
      FROM public.users u
      WHERE u.id = t."userId" AND u."companyId" = t."companyId" AND u."employeeId" = NEW.id AND t."companyId" = NEW."companyId"
        AND t."usedAt" IS NULL AND t."revokedAt" IS NULL;
    UPDATE public.recovery_email_proposals SET "revokedAt" = CURRENT_TIMESTAMP, "revokeReason" = 'inactive'
      WHERE "employeeId" = NEW.id AND "companyId" = NEW."companyId" AND "confirmedAt" IS NULL AND "revokedAt" IS NULL;
    UPDATE public.notification_deliveries SET status = 'canceled', "blockedReason" = NULL, "secretPayload" = NULL, "secretKeyVersion" = NULL, "lockedAt" = NULL
      WHERE "companyId" = NEW."companyId" AND "recipientEmployeeId" = NEW.id AND kind IN ('account_invitation', 'password_reset', 'recovery_email_confirm') AND status IN ('queued', 'sending', 'blocked');
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.resign_deactivates_user() FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 4. 申請(本人・ログイン中)。返り値: ok_mail | no_employee | inactive | rate_limited | forbidden | credentials_changed
--    引数に宛先の平文・ユーザーID・法人IDは取らない(暗号文だけ)。申請時の sessionVersion / twoFactorVersion を控える。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.recovery_email_request(
  p_id text, p_hash text, p_now timestamptz, p_enc text, p_kv integer, p_subject text, p_body text, p_cipher text, p_cipher_kv integer,
  p_session_version integer, p_two_factor_version integer, p_employee_id text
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
  IF p_enc IS NULL OR p_cipher IS NULL THEN RAISE EXCEPTION 'encrypted address and secret link are required' USING ERRCODE = '22023'; END IF;
  -- 利用者の行ロックで、同じ本人の同時の申請・確認・パスワード再設定の申請を直列化する
  SELECT * INTO t FROM public.users WHERE id = u AND "companyId" = c FOR UPDATE;
  IF NOT FOUND OR t.role NOT IN ('employee', 'manager', 'payroll') THEN RETURN 'forbidden'; END IF;
  IF NOT t."isActive" THEN RETURN 'inactive'; END IF;
  IF t."employeeId" IS NULL THEN RETURN 'no_employee'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = t."employeeId" AND e."companyId" = c AND e.status <> 'resigned') THEN RETURN 'inactive'; END IF;
  -- パスワード確認に使った利用者の行の版と、ロック下の行が一致しなければ(確認の最中に認証情報・2FA・紐付けが変わった)、申請を作らない
  IF p_session_version IS NULL OR p_two_factor_version IS NULL OR p_employee_id IS NULL
     OR t."sessionVersion" <> p_session_version OR t."twoFactorVersion" <> p_two_factor_version OR t."employeeId" <> p_employee_id THEN
    RETURN 'credentials_changed';
  END IF;
  IF (SELECT count(*) FROM public.recovery_email_proposals WHERE "userId" = t.id AND "companyId" = c AND "createdAt" > now_utc - interval '1 hour') >= 5 THEN
    RETURN 'rate_limited';
  END IF;

  -- 旧い未確認の申請(期限切れを含む)を失効させ、送信待ちの確認メールを取り消す
  SELECT COALESCE(array_agg(id), ARRAY[]::text[]) INTO old_ids FROM public.recovery_email_proposals
    WHERE "userId" = t.id AND "companyId" = c AND "confirmedAt" IS NULL AND "revokedAt" IS NULL;
  UPDATE public.recovery_email_proposals SET "revokedAt" = now_utc, "revokeReason" = 'superseded' WHERE id = ANY (old_ids);
  PERFORM app_notify._cancel_secret_mail(c, 'recovery_email', old_ids);

  INSERT INTO public.recovery_email_proposals (id, "companyId", "userId", "employeeId", "tokenHash", "encryptedEmail", "keyVersion", "sessionVersion", "twoFactorVersion", "createdAt", "expiresAt")
  VALUES (p_id, c, t.id, t."employeeId", p_hash, p_enc, p_kv, t."sessionVersion", t."twoFactorVersion", now_utc, exp);
  PERFORM app_notify._enqueue_secret_mail(c, 'recovery_email_confirm', t.id, t."employeeId", 'recovery_email', p_id, p_subject, p_body, p_cipher, p_cipher_kv, exp);
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, t.id, 'recovery_email_request', 'User', t.id, 'proposalId=' || p_id);
  RETURN 'ok_mail';
END
$$;
REVOKE ALL ON FUNCTION app_auth.recovery_email_request(text, text, timestamptz, text, integer, text, text, text, integer, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.recovery_email_request(text, text, timestamptz, text, integer, text, text, text, integer, integer, integer, text) TO talmo_app;

-- ---------------------------------------------------------------------
-- 5. 状態(本人・ログイン中)。アドレスの値は返さない。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.recovery_email_status(p_now timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  t record;
  k record;
  p record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  mail text;
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO t FROM public.users WHERE id = u AND "companyId" = c;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO k FROM public.user_contacts WHERE "userId" = u AND "companyId" = c;
  SELECT * INTO p FROM public.recovery_email_proposals
    WHERE "userId" = u AND "companyId" = c AND "confirmedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > now_utc
      AND "sessionVersion" = t."sessionVersion" AND "twoFactorVersion" = t."twoFactorVersion";
  IF FOUND THEN
    SELECT d.status INTO mail FROM public.notification_deliveries d
      WHERE d."companyId" = c AND d."refKind" = 'recovery_email' AND d."refId" = p.id ORDER BY d."createdAt" DESC LIMIT 1;
  END IF;
  RETURN jsonb_build_object(
    'linked', t."employeeId" IS NOT NULL,
    'registered', k.id IS NOT NULL,
    'verified', k."emailVerifiedAt" IS NOT NULL,
    'profileLinked', k."profileLinkedAt" IS NOT NULL,
    'pending', p.id IS NOT NULL,
    'pendingExpiresAt', CASE WHEN p.id IS NOT NULL THEN to_char(p."expiresAt", 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
    'mailStatus', mail
  );
END
$$;
REVOKE ALL ON FUNCTION app_auth.recovery_email_status(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.recovery_email_status(timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 6. 取り消し(本人)。返り値: ok | not_open
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.recovery_email_cancel(p_now timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  ids text[];
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM public.users WHERE id = u AND "companyId" = c FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT COALESCE(array_agg(id), ARRAY[]::text[]) INTO ids FROM public.recovery_email_proposals
    WHERE "userId" = u AND "companyId" = c AND "confirmedAt" IS NULL AND "revokedAt" IS NULL;
  IF cardinality(ids) = 0 THEN RETURN 'not_open'; END IF;
  UPDATE public.recovery_email_proposals SET "revokedAt" = now_utc, "revokeReason" = 'cancelled' WHERE id = ANY (ids);
  PERFORM app_notify._cancel_secret_mail(c, 'recovery_email', ids);
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'recovery_email_cancel', 'User', u, 'proposalId=' || ids[1]);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.recovery_email_cancel(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.recovery_email_cancel(timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 7. リンクの確認(状態の表示だけ。何も変更しない)。GET・プレビューでは確定しない。
--    返り値: valid | invalid | wrong_account | used | revoked | expired
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.recovery_email_inspect(p_hash text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  p record;
  t record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO p FROM public.recovery_email_proposals WHERE "tokenHash" = p_hash;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  IF p."userId" <> u OR p."companyId" <> c THEN RETURN 'wrong_account'; END IF;
  IF p."confirmedAt" IS NOT NULL THEN RETURN 'used'; END IF;
  IF p."revokedAt" IS NOT NULL THEN RETURN 'revoked'; END IF;
  IF p."expiresAt" <= now_utc THEN RETURN 'expired'; END IF;
  SELECT * INTO t FROM public.users WHERE id = u AND "companyId" = c;
  IF NOT FOUND OR NOT t."isActive" OR t."sessionVersion" <> p."sessionVersion" OR t."twoFactorVersion" <> p."twoFactorVersion" THEN RETURN 'revoked'; END IF;
  RETURN 'valid';
END
$$;
REVOKE ALL ON FUNCTION app_auth.recovery_email_inspect(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.recovery_email_inspect(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 8. 確認(本人・ログイン中。POSTだけ)。利用者の行→申請の行の順にロックし、原子的に消費する。
--    status: ok | invalid | wrong_account | used | revoked | expired
--    ok のときだけ、プロフィールの更新用に 従業員ID・暗号化アドレス・鍵版 を返す(アプリが同じトランザクションで復号して反映する)。
--    ・user_contacts を新アドレスで置き換え(確認済み・プロフィールと兼用の印)
--    ・旧アドレス向けに発行済みの未使用の再設定リンクを失効し、送信待ちの再設定メールを取り消す
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.recovery_email_confirm(p_hash text, p_now timestamptz)
RETURNS TABLE (status text, "employeeId" text, "encryptedEmail" text, "keyVersion" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  p record;
  t record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  reset_ids text[];
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  -- ロック順は申請(request)・取消と同じ: 利用者の行 → 申請の行(デッドロックを避ける)
  SELECT * INTO t FROM public.users WHERE id = u AND "companyId" = c FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO p FROM public.recovery_email_proposals WHERE "tokenHash" = p_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text, NULL::integer; RETURN; END IF;
  IF p."userId" <> u OR p."companyId" <> c THEN RETURN QUERY SELECT 'wrong_account'::text, NULL::text, NULL::text, NULL::integer; RETURN; END IF;
  IF p."confirmedAt" IS NOT NULL THEN RETURN QUERY SELECT 'used'::text, NULL::text, NULL::text, NULL::integer; RETURN; END IF;
  IF p."revokedAt" IS NOT NULL THEN RETURN QUERY SELECT 'revoked'::text, NULL::text, NULL::text, NULL::integer; RETURN; END IF;
  IF p."expiresAt" <= now_utc THEN
    UPDATE public.recovery_email_proposals SET "revokedAt" = now_utc, "revokeReason" = 'expired' WHERE id = p.id;
    PERFORM app_notify._cancel_secret_mail(c, 'recovery_email', ARRAY[p.id]);
    RETURN QUERY SELECT 'expired'::text, NULL::text, NULL::text, NULL::integer; RETURN;
  END IF;
  -- 申請のあとにパスワード・役割・有効/無効・2FAが変わった、または従業員の紐付け・在籍が変わったときは確定しない
  IF NOT t."isActive" OR t."sessionVersion" <> p."sessionVersion" OR t."twoFactorVersion" <> p."twoFactorVersion"
     OR t."employeeId" IS DISTINCT FROM p."employeeId"
     OR NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = p."employeeId" AND e."companyId" = c AND e.status <> 'resigned') THEN
    UPDATE public.recovery_email_proposals SET "revokedAt" = now_utc, "revokeReason" = 'credentials_changed' WHERE id = p.id;
    PERFORM app_notify._cancel_secret_mail(c, 'recovery_email', ARRAY[p.id]);
    RETURN QUERY SELECT 'revoked'::text, NULL::text, NULL::text, NULL::integer; RETURN;
  END IF;

  UPDATE public.recovery_email_proposals SET "confirmedAt" = now_utc WHERE id = p.id;
  INSERT INTO public.user_contacts (id, "companyId", "userId", "employeeId", "encryptedEmail", "keyVersion", "emailVerifiedAt", "profileLinkedAt", "createdAt", "updatedAt")
  VALUES (gen_random_uuid()::text, c, u, p."employeeId", p."encryptedEmail", p."keyVersion", now_utc, now_utc, now_utc, now_utc)
  ON CONFLICT ("userId") DO UPDATE
    SET "encryptedEmail" = EXCLUDED."encryptedEmail", "keyVersion" = EXCLUDED."keyVersion", "employeeId" = EXCLUDED."employeeId",
        "emailVerifiedAt" = now_utc, "profileLinkedAt" = now_utc, "updatedAt" = now_utc;

  SELECT COALESCE(array_agg(r.id), ARRAY[]::text[]) INTO reset_ids FROM public.password_reset_tokens r
    WHERE r."userId" = u AND r."companyId" = c AND r."usedAt" IS NULL AND r."revokedAt" IS NULL;
  UPDATE public.password_reset_tokens SET "revokedAt" = now_utc, "revokeReason" = 'recovery_email_changed' WHERE id = ANY (reset_ids);
  PERFORM app_notify._cancel_secret_mail(c, 'password_reset', reset_ids);

  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'recovery_email_confirm', 'User', u, 'proposalId=' || p.id || ' resetLinksRevoked=' || cardinality(reset_ids));
  RETURN QUERY SELECT 'ok'::text, p."employeeId", p."encryptedEmail", p."keyVersion";
END
$$;
REVOKE ALL ON FUNCTION app_auth.recovery_email_confirm(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.recovery_email_confirm(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 9. パスワード再設定の完了(20261217000600 の差し替え)。確認・申請と同じロック順(利用者の行 → 再設定トークンの行)にそろえる。
--    旧版は トークン → 利用者 の順で、確認(利用者 → トークンの失効)と並行するとデッドロックした。
--    トークンの対象(利用者・法人)をロックなしで読み、その利用者をロックしてから、トークンをロックして読み直し、元の条件をすべて確認し直す。
--    判定の順序・返り値・副作用は旧版と同じ: ok | invalid | used | revoked | expired | inactive
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_auth.complete_password_reset(p_hash text, p_now timestamptz, p_password_hash text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  pre record;
  t record;
  u record;
  user_found boolean;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  mailed boolean;
BEGIN
  SELECT "userId", "companyId" INTO pre FROM public.password_reset_tokens WHERE "tokenHash" = p_hash;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  SELECT * INTO u FROM public.users WHERE id = pre."userId" AND "companyId" = pre."companyId" FOR UPDATE;
  user_found := FOUND;
  SELECT * INTO t FROM public.password_reset_tokens WHERE "tokenHash" = p_hash FOR UPDATE;
  IF NOT FOUND OR t."userId" <> pre."userId" OR t."companyId" <> pre."companyId" THEN RETURN 'invalid'; END IF;
  IF t."usedAt" IS NOT NULL THEN RETURN 'used'; END IF;
  IF t."revokedAt" IS NOT NULL THEN RETURN 'revoked'; END IF;
  IF NOT user_found OR NOT u."isActive" OR (u."employeeId" IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.employees e WHERE e.id = u."employeeId" AND e."companyId" = u."companyId" AND e.status = 'resigned')) THEN
    RETURN 'inactive';
  END IF;
  IF t."expiresAt" <= now_utc THEN RETURN 'expired'; END IF;

  mailed := EXISTS (SELECT 1 FROM public.notification_deliveries d WHERE d."companyId" = t."companyId" AND d."refKind" = 'password_reset' AND d."refId" = t.id AND d.status = 'sent');
  UPDATE public.users SET "passwordHash" = p_password_hash, "updatedAt" = now_utc WHERE id = u.id;
  UPDATE public.password_reset_tokens SET "usedAt" = now_utc WHERE id = t.id;
  UPDATE public.password_reset_tokens SET "revokedAt" = now_utc, "revokeReason" = 'used_elsewhere'
    WHERE "userId" = u.id AND "companyId" = u."companyId" AND id <> t.id AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  PERFORM app_notify._cancel_secret_mail(t."companyId", 'password_reset',
    (SELECT COALESCE(array_agg(id), ARRAY[]::text[]) FROM public.password_reset_tokens WHERE "userId" = u.id AND "companyId" = u."companyId"));
  IF mailed THEN
    UPDATE public.user_contacts SET "emailVerifiedAt" = COALESCE("emailVerifiedAt", now_utc), "updatedAt" = now_utc WHERE "userId" = u.id AND "companyId" = u."companyId";
  END IF;
  PERFORM app_notify._enqueue(u."companyId", 'security_password_changed', 'pwchange:' || t.id, ARRAY[u.id],
    'パスワードが変更されました', 'パスワードの再設定が完了しました。心当たりがない場合は、すぐに管理者へ連絡してください。', '/talmo/notifications');
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, u."companyId", u.id, 'password_reset_complete', 'User', u.id, 'tokenId=' || t.id || ' origin=' || t.origin);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.complete_password_reset(text, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.complete_password_reset(text, timestamptz, text) TO talmo_app;

COMMIT;

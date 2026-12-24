-- ロールバック: 個人ページの「連絡先・認証用の兼用メールアドレス登録」を取り除く。
-- 順序: 本ファイル → 20261224000400 の down → ...(新しい順)。
-- 実行後は `prisma migrate resolve --rolled-back 20261224000500_recovery_email_registration` で履歴を戻す。
-- 注意: 確認待ちの申請(recovery_email_proposals)は削除される。確認済みで置き換わった user_contacts の宛先・失効済みの再設定リンク・監査ログは戻さない。
--       未送信の確認メール(kind = recovery_email_confirm)は取り消し、その行は残す(制約から種別を外せるよう、配信行は削除する)。
--       アプリも旧版へ戻すこと(新しいアプリはこれらの関数を前提にする)。2回流しても失敗しない(IF EXISTS)。

BEGIN;

DROP FUNCTION IF EXISTS app_auth.recovery_email_confirm(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.recovery_email_inspect(text, timestamptz);
DROP FUNCTION IF EXISTS app_auth.recovery_email_cancel(timestamptz);
DROP FUNCTION IF EXISTS app_auth.recovery_email_status(timestamptz);
DROP FUNCTION IF EXISTS app_auth.recovery_email_request(text, text, timestamptz, text, integer, text, text, text, integer, integer, integer, text);

-- 配信行(確認メール)を片付ける(新しい種別の行が残ると、旧い kind の制約を戻せない)
DELETE FROM public.notification_deliveries WHERE kind = 'recovery_email_confirm';

-- 20261217000500 の claim_deliveries / retry_delivery、20261217000600 の resign_deactivates_user に戻す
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
         COALESCE(c."encryptedEmail", i."encryptedEmail"),
         COALESCE(c."keyVersion", i."emailKeyVersion"),
         upd.attempts
  FROM upd
  LEFT JOIN public.notifications n ON n.id = upd."notificationId" AND n."companyId" = upd."companyId"
  LEFT JOIN public.user_contacts c ON c."userId" = upd."recipientUserId" AND c."companyId" = upd."companyId"
  LEFT JOIN public.account_invitations i ON i.id = upd."refId" AND upd."refKind" = 'account_invitation' AND i."companyId" = upd."companyId";
END
$$;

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
  IF d.kind IN ('account_invitation', 'password_reset') AND d."secretPayload" IS NULL THEN RETURN false; END IF;
  UPDATE public.notification_deliveries
  SET status = 'queued', "blockedReason" = NULL, attempts = 0, "nextAttemptAt" = CURRENT_TIMESTAMP, "lastErrorCode" = NULL
  WHERE id = p_id;
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'notification_retry', 'NotificationDelivery', p_id, 'kind=' || d.kind);
  RETURN true;
END
$$;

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
    UPDATE public.notification_deliveries SET status = 'canceled', "blockedReason" = NULL, "secretPayload" = NULL, "secretKeyVersion" = NULL, "lockedAt" = NULL
      WHERE "companyId" = NEW."companyId" AND "recipientEmployeeId" = NEW.id AND kind IN ('account_invitation', 'password_reset') AND status IN ('queued', 'sending', 'blocked');
  END IF;
  RETURN NEW;
END
$$;

DROP TABLE IF EXISTS public.recovery_email_proposals;
DROP FUNCTION IF EXISTS app_guard.recovery_email_proposal_guard();

-- 兼用の印の列を外す(旧い列権限ごと消える)
ALTER TABLE public.user_contacts DROP COLUMN IF EXISTS "profileLinkedAt";

-- 失効理由と配信の種別の制約を戻す(戻せない行 = 'recovery_email_changed' の再設定トークンは理由を 'revoked' に置き換えてから)
ALTER TABLE public.password_reset_tokens DISABLE TRIGGER trg_token_terminal_guard;
UPDATE public.password_reset_tokens SET "revokeReason" = 'revoked' WHERE "revokeReason" = 'recovery_email_changed';
ALTER TABLE public.password_reset_tokens ENABLE TRIGGER trg_token_terminal_guard;
ALTER TABLE public.password_reset_tokens DROP CONSTRAINT IF EXISTS password_reset_tokens_revoke_reason_check;
ALTER TABLE public.password_reset_tokens ADD CONSTRAINT password_reset_tokens_revoke_reason_check CHECK (
  ("revokedAt" IS NULL AND "revokeReason" IS NULL)
  OR ("revokedAt" IS NOT NULL AND "revokeReason" IN ('revoked', 'reissued', 'used_elsewhere', 'deactivated'))
);
ALTER TABLE public.notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_kind_check;
ALTER TABLE public.notification_deliveries ADD CONSTRAINT notification_deliveries_kind_check CHECK (kind IN (
  'shift_recruit_open', 'shift_deadline_reminder', 'shift_deadline_closed', 'shift_published', 'shift_changed',
  'correction_decided', 'payslip_published', 'security_password_changed', 'account_invitation', 'password_reset'
));

-- 20261217000600 の complete_password_reset(トークン → 利用者の順のロック)に戻す
CREATE OR REPLACE FUNCTION app_auth.complete_password_reset(p_hash text, p_now timestamptz, p_password_hash text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  t record;
  u record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  mailed boolean;
BEGIN
  SELECT * INTO t FROM public.password_reset_tokens WHERE "tokenHash" = p_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  IF t."usedAt" IS NOT NULL THEN RETURN 'used'; END IF;
  IF t."revokedAt" IS NOT NULL THEN RETURN 'revoked'; END IF;
  SELECT * INTO u FROM public.users WHERE id = t."userId" AND "companyId" = t."companyId" FOR UPDATE;
  IF NOT FOUND OR NOT u."isActive" OR (u."employeeId" IS NOT NULL AND EXISTS (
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

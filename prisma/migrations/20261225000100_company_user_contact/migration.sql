-- TALMO: 従業員レコードを持たない利用者(契約時に事業者が発行する最初の給与担当)にも、認証用の連絡先メールを持てるようにする。
--   - 給与担当の発行のためだけに従業員(給与計算・名簿の対象)を作らない。
--   - employeeId が NULL の行のメールは AAD =「法人・利用者ID」で暗号化する(従業員がある行は従来どおり「法人・従業員」)。
--   - 送信ワーカーの claim_deliveries は、その行に限り復号の結び付け先として利用者IDを返す。既存の行の動作は変えない。
-- 手順: docs/TALMO_CUSTOMER_PROVISIONING.md

BEGIN;

ALTER TABLE "user_contacts" ALTER COLUMN "employeeId" DROP NOT NULL;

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
         -- 宛先の復号に使う結び付け先。従業員の無い連絡先(法人の給与担当)は利用者IDで暗号化している
         CASE WHEN c."id" IS NOT NULL AND c."employeeId" IS NULL THEN c."userId" ELSE COALESCE(upd."recipientEmployeeId", c."employeeId") END,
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

COMMIT;

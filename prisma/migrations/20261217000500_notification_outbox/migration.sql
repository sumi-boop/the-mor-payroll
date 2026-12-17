-- TALMO: 通知(アプリ内通知 + メール送信outbox + 通知設定 + 締切の定時通知)
-- 詳細: docs/TALMO_ACCOUNT_NOTIFICATIONS.md
--
-- 追加のみ(既存の列・データは変更しない。shift_periods に任意の提出締切 submitDeadline を足すだけ)。
--   - notifications            : アプリ内通知(受信箱)。本人だけが読める・既読にできる。作成はDB関数 app_notify.enqueue 経由だけ
--   - notification_deliveries  : 配信のoutbox(channel = in_app | email)。メール送信の状態(queued/sending/sent/failed/blocked/expired/canceled)を持つ
--       * 一意キー (companyId, recipientUserId, channel, dedupeKey) で二重通知を防ぐ(業務トランザクションと同時にenqueueされ、再実行・多重実行でも1件)
--       * 招待・パスワード再設定のメールは秘密リンクを含む。リンクの平文は保存せず、AES-256-GCMで暗号化した secretPayload にだけ置き、
--         送信成功/失敗確定/期限切れ/取消のどれかで直ちにNULLにする(送信用の一時保管)。件名・本文の雛形にはリンクを含めない({{link}} の置換は送信時)
--       * 読めるのは同法人の給与担当(配信履歴)。招待・再設定の配信状態だけ、担当店舗の従業員に限って店長にも見える
--   - notification_preferences : 本人が通知種別ごとにメールを受け取るか(opt-in。既定はOFF)。セキュリティ通知は対象外(常に送る)
--   - user_contacts            : 本人の連絡先メール(暗号化。AAD = 法人・従業員)。メール通知は確認済み(emailVerifiedAt)の宛先にだけ送る
--   - app_notify.scheduler_state: 定時実行(締切前通知など)の最終実行の記録(法人情報なし)
-- DB関数(schema app_notify。すべて SECURITY DEFINER・search_path 固定・PUBLICの実行権限なし):
--   - enqueue(...)             : 検証済みの法人コンテキスト内で、受信者(同法人の有効な利用者)へアプリ内通知とメールoutboxを一意キーつきで作る(talmo_app)
--   - scan_shift_deadlines(now): 提出締切の前(24時間前)・締切後の通知を、全法人分まとめて作る。定時実行のエンドポイント専用(talmo_app)
--   - claim_deliveries(...)/finish_delivery(...)/sync_provider_state(...): 送信ワーカー用(talmo_app)
--   - retry_delivery(id)       : 給与担当が失敗・保留のメールを再試行(同法人・給与担当のみ)
--   - purge_expired(now)       : 保持期間(通知180日・完了した配信の履歴180日・秘密リンクの送信記録30日)を過ぎた行の削除
--   - record_tick / last_tick  : 定時実行の最終実行時刻
-- talmo_batch には何も付けない。

CREATE SCHEMA IF NOT EXISTS app_notify;
REVOKE ALL ON SCHEMA app_notify FROM PUBLIC;
GRANT USAGE ON SCHEMA app_notify TO talmo_app;

-- AlterTable
ALTER TABLE "shift_periods" ADD COLUMN "submitDeadline" TIMESTAMP(3);

-- ---------------------------------------------------------------------
-- notifications
-- ---------------------------------------------------------------------
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "linkPath" TEXT,
    "dedupeKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notifications_type_check" CHECK ("type" IN (
      'shift_recruit_open', 'shift_deadline_reminder', 'shift_deadline_closed', 'shift_published', 'shift_changed',
      'correction_decided', 'payslip_published', 'security_password_changed'
    )),
    CONSTRAINT "notifications_title_check" CHECK (length("title") BETWEEN 1 AND 100),
    CONSTRAINT "notifications_body_check" CHECK (length("body") BETWEEN 1 AND 500),
    CONSTRAINT "notifications_dedupe_check" CHECK (length("dedupeKey") BETWEEN 1 AND 200),
    -- 遷移先は自アプリ内の固定の画面だけ(外部URL・クエリの秘密・フラグメントを入れさせない)
    CONSTRAINT "notifications_link_check" CHECK ("linkPath" IS NULL OR "linkPath" ~ '^/talmo/(employee|manager|payroll|notifications)(\?tab=[a-z]{1,20})?$')
);
CREATE UNIQUE INDEX "notifications_id_companyId_key" ON "notifications"("id", "companyId");
CREATE UNIQUE INDEX "notifications_companyId_recipientUserId_dedupeKey_key" ON "notifications"("companyId", "recipientUserId", "dedupeKey");
CREATE INDEX "notifications_companyId_recipientUserId_createdAt_id_idx" ON "notifications"("companyId", "recipientUserId", "createdAt" DESC, "id" DESC);
CREATE INDEX "notifications_expiresAt_idx" ON "notifications"("expiresAt");
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipientUserId_companyId_fkey" FOREIGN KEY ("recipientUserId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- notification_deliveries(outbox)
-- ---------------------------------------------------------------------
CREATE TABLE "notification_deliveries" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "notificationId" TEXT,
    "recipientUserId" TEXT,
    "recipientEmployeeId" TEXT,
    "channel" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "blockedReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "subject" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL,
    "secretPayload" TEXT,
    "secretKeyVersion" INTEGER,
    "refKind" TEXT,
    "refId" TEXT,
    "provider" TEXT,
    "providerMessageId" TEXT,
    "sentAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_deliveries_channel_check" CHECK ("channel" IN ('in_app', 'email')),
    CONSTRAINT "notification_deliveries_kind_check" CHECK ("kind" IN (
      'shift_recruit_open', 'shift_deadline_reminder', 'shift_deadline_closed', 'shift_published', 'shift_changed',
      'correction_decided', 'payslip_published', 'security_password_changed', 'account_invitation', 'password_reset'
    )),
    CONSTRAINT "notification_deliveries_status_check" CHECK ("status" IN ('queued', 'sending', 'sent', 'failed', 'blocked', 'expired', 'canceled')),
    CONSTRAINT "notification_deliveries_blocked_reason_check" CHECK (
      ("status" = 'blocked' AND "blockedReason" IN ('provider_unconfigured', 'no_email'))
      OR ("status" <> 'blocked' AND "blockedReason" IS NULL)
    ),
    CONSTRAINT "notification_deliveries_attempts_check" CHECK ("attempts" BETWEEN 0 AND 20),
    CONSTRAINT "notification_deliveries_error_code_check" CHECK ("lastErrorCode" IS NULL OR "lastErrorCode" ~ '^[a-z0-9_]{1,64}$'),
    CONSTRAINT "notification_deliveries_dedupe_check" CHECK (length("dedupeKey") BETWEEN 1 AND 200),
    CONSTRAINT "notification_deliveries_text_check" CHECK (length("subject") BETWEEN 1 AND 200 AND length("bodyText") BETWEEN 1 AND 2000),
    -- 秘密リンクは暗号文だけ(形式は pii.ts と同じ。平文を保存させない)。鍵版と対で持つ
    CONSTRAINT "notification_deliveries_secret_format_check" CHECK (
      ("secretPayload" IS NULL AND "secretKeyVersion" IS NULL)
      OR ("secretKeyVersion" >= 1 AND length("secretPayload") BETWEEN 40 AND 4000
          AND "secretPayload" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$')
    ),
    -- 終わった配信に秘密リンクを残さない
    CONSTRAINT "notification_deliveries_secret_lifecycle_check" CHECK ("secretPayload" IS NULL OR "status" IN ('queued', 'sending', 'blocked')),
    CONSTRAINT "notification_deliveries_ref_check" CHECK (("refKind" IS NULL) = ("refId" IS NULL)),
    -- 受信者がいない配信は招待メール(従業員が宛先)だけ
    CONSTRAINT "notification_deliveries_recipient_check" CHECK ("recipientUserId" IS NOT NULL OR ("kind" = 'account_invitation' AND "recipientEmployeeId" IS NOT NULL)),
    CONSTRAINT "notification_deliveries_in_app_check" CHECK ("channel" = 'email' OR ("status" = 'sent' AND "secretPayload" IS NULL AND "recipientUserId" IS NOT NULL))
);
CREATE UNIQUE INDEX "notification_deliveries_dedupe_key" ON "notification_deliveries"("companyId", "channel", "dedupeKey", (COALESCE("recipientUserId", '')));
CREATE INDEX "notification_deliveries_companyId_createdAt_id_idx" ON "notification_deliveries"("companyId", "createdAt" DESC, "id" DESC);
CREATE INDEX "notification_deliveries_companyId_status_idx" ON "notification_deliveries"("companyId", "status");
CREATE INDEX "notification_deliveries_refKind_refId_idx" ON "notification_deliveries"("refKind", "refId");
CREATE INDEX "notification_deliveries_queue_idx" ON "notification_deliveries"("status", "nextAttemptAt") WHERE "channel" = 'email';
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notificationId_companyId_fkey" FOREIGN KEY ("notificationId", "companyId") REFERENCES "notifications"("id", "companyId") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_recipientUserId_companyId_fkey" FOREIGN KEY ("recipientUserId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_recipientEmployeeId_companyId_fkey" FOREIGN KEY ("recipientEmployeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- notification_preferences / user_contacts
-- ---------------------------------------------------------------------
CREATE TABLE "notification_preferences" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id"),
    -- セキュリティ通知は設定できない(常に送る)
    CONSTRAINT "notification_preferences_type_check" CHECK ("type" IN (
      'shift_recruit_open', 'shift_deadline_reminder', 'shift_deadline_closed', 'shift_published', 'shift_changed',
      'correction_decided', 'payslip_published'
    ))
);
CREATE UNIQUE INDEX "notification_preferences_userId_type_key" ON "notification_preferences"("userId", "type");
CREATE INDEX "notification_preferences_companyId_userId_idx" ON "notification_preferences"("companyId", "userId");
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_userId_companyId_fkey" FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "user_contacts" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "encryptedEmail" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "emailVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_contacts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "user_contacts_key_version_check" CHECK ("keyVersion" >= 1),
    CONSTRAINT "user_contacts_payload_format_check" CHECK (
      length("encryptedEmail") BETWEEN 40 AND 2000
      AND "encryptedEmail" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$'
    )
);
CREATE UNIQUE INDEX "user_contacts_userId_key" ON "user_contacts"("userId");
CREATE UNIQUE INDEX "user_contacts_userId_companyId_key" ON "user_contacts"("userId", "companyId");
CREATE INDEX "user_contacts_companyId_idx" ON "user_contacts"("companyId");
ALTER TABLE "user_contacts" ADD CONSTRAINT "user_contacts_userId_companyId_fkey" FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "user_contacts" ADD CONSTRAINT "user_contacts_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- 法人整合・不変条件(companyId は空・変更不可)
-- ---------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notifications', 'notification_deliveries', 'notification_preferences', 'user_contacts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (length("companyId") > 0)', t, t || '_company_nonempty');
    EXECUTE format('CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.%I FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change()', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', t);
  END LOOP;
END $$;

-- 配信は状態の遷移だけ(完了後に戻さない)。DB関数以外からの更新はそもそも権限がない(念のための多層防御)
CREATE FUNCTION app_guard.delivery_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('sent', 'failed', 'expired', 'canceled') AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT (OLD.status IN ('failed') AND NEW.status = 'queued') THEN
    RAISE EXCEPTION 'a finished delivery cannot change state' USING ERRCODE = '23514';
  END IF;
  NEW."updatedAt" := CURRENT_TIMESTAMP;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.delivery_guard() FROM PUBLIC;
CREATE TRIGGER trg_delivery_guard BEFORE UPDATE ON public.notification_deliveries
  FOR EACH ROW EXECUTE FUNCTION app_guard.delivery_guard();

-- ---------------------------------------------------------------------
-- RLS と権限(talmo_app)
-- ---------------------------------------------------------------------
-- 受信箱: 本人だけが読める。更新できるのは readAt だけ(列権限)。作成・削除は DB関数だけ
CREATE POLICY own_read ON public.notifications FOR SELECT TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND "recipientUserId" = app_auth.current_user_id());
CREATE POLICY own_mark_read ON public.notifications FOR UPDATE TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND "recipientUserId" = app_auth.current_user_id())
  WITH CHECK ("companyId" = app_auth.current_company_id() AND "recipientUserId" = app_auth.current_user_id());
GRANT SELECT ON public.notifications TO talmo_app;
GRANT UPDATE ("readAt") ON public.notifications TO talmo_app;

-- 通知設定: 本人の行だけ
CREATE POLICY own_all ON public.notification_preferences FOR ALL TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND "userId" = app_auth.current_user_id())
  WITH CHECK ("companyId" = app_auth.current_company_id() AND "userId" = app_auth.current_user_id());
GRANT SELECT, INSERT ON public.notification_preferences TO talmo_app;
GRANT UPDATE ("emailEnabled", "updatedAt") ON public.notification_preferences TO talmo_app;

-- 連絡先: 本人だけが(存在・確認状況を)読める。作成・更新はDB関数(招待の受諾)だけ。暗号文の復号は送信ワーカー(DB関数 claim_deliveries 経由)だけ
CREATE POLICY own_read ON public.user_contacts FOR SELECT TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND "userId" = app_auth.current_user_id());
GRANT SELECT ("id", "companyId", "userId", "employeeId", "emailVerifiedAt", "createdAt", "updatedAt") ON public.user_contacts TO talmo_app; -- 暗号文の列は読ませない

-- 配信履歴: 給与担当は自法人の全件。作成・更新はDB関数だけ。
-- (招待・再設定のmigration 20261217000600 が、担当店舗の従業員の招待・再設定の配信状態だけを店長にも見せる追加ポリシーを足す)
CREATE POLICY payroll_read ON public.notification_deliveries FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = app_auth.current_user_id() AND u."companyId" = notification_deliveries."companyId" AND u."isActive" AND u.role = 'payroll')
  );
-- 暗号文(secretPayload / secretKeyVersion)は誰にも読ませない: 列権限で SELECT から除く
GRANT SELECT ("id", "companyId", "notificationId", "recipientUserId", "recipientEmployeeId", "channel", "kind", "dedupeKey", "status", "blockedReason",
              "attempts", "nextAttemptAt", "lastErrorCode", "subject", "refKind", "refId", "provider", "sentAt", "expiresAt", "createdAt", "updatedAt")
  ON public.notification_deliveries TO talmo_app;

-- ---------------------------------------------------------------------
-- 定時実行の最終実行(法人情報なし。DB関数だけが読み書きする)
-- ---------------------------------------------------------------------
CREATE TABLE app_notify.scheduler_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  "lastTickAt" timestamptz NOT NULL,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb
);
REVOKE ALL ON app_notify.scheduler_state FROM PUBLIC;

-- ---------------------------------------------------------------------
-- DB関数
-- ---------------------------------------------------------------------
-- 内部: 法人を明示して通知を作る(talmo_app には付与しない。enqueue と scan_shift_deadlines だけが呼ぶ)
CREATE FUNCTION app_notify._enqueue(p_company text, p_type text, p_dedupe text, p_recipients text[], p_title text, p_body text, p_link text)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  r record;
  nid text;
  made integer := 0;
  security boolean := (p_type = 'security_password_changed');
BEGIN
  IF p_company IS NULL OR p_company = '' THEN
    RAISE EXCEPTION 'tenant is required' USING ERRCODE = '42501';
  END IF;
  FOR r IN
    SELECT u.id AS uid, (c.id IS NOT NULL AND c."emailVerifiedAt" IS NOT NULL) AS verified, COALESCE(pr."emailEnabled", false) AS opted
    FROM public.users u
    LEFT JOIN public.user_contacts c ON c."userId" = u.id AND c."companyId" = u."companyId"
    LEFT JOIN public.notification_preferences pr ON pr."userId" = u.id AND pr."companyId" = u."companyId" AND pr.type = p_type
    WHERE u."companyId" = p_company AND u."isActive" AND u.id = ANY (p_recipients)
    ORDER BY u.id
  LOOP
    nid := NULL;
    INSERT INTO public.notifications (id, "companyId", "recipientUserId", type, title, body, "linkPath", "dedupeKey", "expiresAt")
    VALUES (gen_random_uuid()::text, p_company, r.uid, p_type, p_title, p_body, p_link, p_dedupe, CURRENT_TIMESTAMP + interval '180 days')
    ON CONFLICT ("companyId", "recipientUserId", "dedupeKey") DO NOTHING
    RETURNING id INTO nid;
    IF nid IS NULL THEN CONTINUE; END IF; -- すでに作成済み(再実行・多重実行)
    made := made + 1;

    INSERT INTO public.notification_deliveries (id, "companyId", "notificationId", "recipientUserId", channel, kind, "dedupeKey", status, subject, "bodyText", "sentAt", "expiresAt")
    VALUES (gen_random_uuid()::text, p_company, nid, r.uid, 'in_app', p_type, p_dedupe, 'sent', p_title, p_body, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + interval '180 days');

    -- メールは「セキュリティ通知(常に)」か「本人がオプトインした種別」だけ。宛先が確認済みでなければ blocked(no_email)として見える状態にする
    IF security OR r.opted THEN
      INSERT INTO public.notification_deliveries (id, "companyId", "notificationId", "recipientUserId", channel, kind, "dedupeKey", status, "blockedReason", subject, "bodyText", "expiresAt")
      VALUES (gen_random_uuid()::text, p_company, nid, r.uid, 'email', p_type, p_dedupe,
              CASE WHEN r.verified THEN 'queued' ELSE 'blocked' END,
              CASE WHEN r.verified THEN NULL ELSE 'no_email' END,
              '【TALMO】' || p_title, p_body, CURRENT_TIMESTAMP + interval '3 days');
    END IF;
  END LOOP;
  RETURN made;
END
$$;
REVOKE ALL ON FUNCTION app_notify._enqueue(text, text, text, text[], text, text, text) FROM PUBLIC;

-- 業務サービスから呼ぶ入口: 検証済みの法人コンテキスト(利用者つき)の中だけ。別法人の利用者は受信者になれない
CREATE FUNCTION app_notify.enqueue(p_type text, p_dedupe text, p_recipients text[], p_title text, p_body text, p_link text)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
BEGIN
  IF c IS NULL OR app_auth.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501';
  END IF;
  RETURN app_notify._enqueue(c, p_type, p_dedupe, p_recipients, p_title, p_body, p_link);
END
$$;
REVOKE ALL ON FUNCTION app_notify.enqueue(text, text, text[], text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.enqueue(text, text, text[], text, text, text) TO talmo_app;

-- 秘密リンクつきメール(招待・パスワード再設定)のoutboxを作る内部関数(talmo_app には付与しない。招待・再設定のDB関数だけが呼ぶ)
CREATE FUNCTION app_notify._enqueue_secret_mail(
  p_company text, p_kind text, p_user text, p_employee text, p_ref_kind text, p_ref_id text,
  p_subject text, p_body text, p_cipher text, p_key_version integer, p_expires timestamp
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  did text := gen_random_uuid()::text;
BEGIN
  INSERT INTO public.notification_deliveries (id, "companyId", "recipientUserId", "recipientEmployeeId", channel, kind, "dedupeKey", status, subject, "bodyText",
                                              "secretPayload", "secretKeyVersion", "refKind", "refId", "expiresAt")
  VALUES (did, p_company, p_user, p_employee, 'email', p_kind, p_ref_kind || ':' || p_ref_id, 'queued', p_subject, p_body, p_cipher, p_key_version, p_ref_kind, p_ref_id, p_expires);
  RETURN did;
END
$$;
REVOKE ALL ON FUNCTION app_notify._enqueue_secret_mail(text, text, text, text, text, text, text, text, text, integer, timestamp) FROM PUBLIC;

-- 提出締切の通知(定時実行から呼ぶ。全法人分)。再実行・多重実行しても同じ通知は1件(一意キー = 期間 + 締切の時刻)
--   締切の24時間前〜締切: 未提出の所属従業員へ「提出期限が近い」
--   締切後(3日以内): 未提出の所属従業員へ「締切を過ぎた」、担当店長へ未提出の人数(氏名は含めない)
CREATE FUNCTION app_notify.scan_shift_deadlines(p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  p record;
  ids text[];
  unsubmitted integer;
  mgr_ids text[];
  reminders integer := 0;
  closed integer := 0;
  period_label text;
  deadline_label text;
BEGIN
  FOR p IN
    SELECT sp.id, sp."companyId", sp."storeId", sp."startDate", sp."endDate", sp."submitDeadline", s.name AS store_name
    FROM public.shift_periods sp
    JOIN public.stores s ON s.id = sp."storeId" AND s."companyId" = sp."companyId"
    WHERE sp.status = 'draft' AND sp."submitDeadline" IS NOT NULL
      AND sp."submitDeadline" > now_utc - interval '3 days' AND sp."submitDeadline" <= now_utc + interval '24 hours'
  LOOP
    period_label := to_char(p."startDate"::date, 'FMMM"月"FMDD"日"') || '〜' || to_char(p."endDate"::date, 'FMMM"月"FMDD"日"');
    deadline_label := to_char((p."submitDeadline" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Tokyo', 'FMMM"月"FMDD"日" HH24:MI');

    SELECT COALESCE(array_agg(u.id ORDER BY u.id), ARRAY[]::text[]) INTO ids
    FROM public.users u
    JOIN public.employees e ON e.id = u."employeeId" AND e."companyId" = u."companyId" AND e.status = 'active'
    JOIN public.employee_stores es ON es."employeeId" = e.id AND es."companyId" = e."companyId" AND es."storeId" = p."storeId"
    WHERE u."companyId" = p."companyId" AND u."isActive"
      AND NOT EXISTS (SELECT 1 FROM public.shift_preferences pf WHERE pf."periodId" = p.id AND pf."companyId" = p."companyId" AND pf."employeeId" = e.id);
    unsubmitted := COALESCE(array_length(ids, 1), 0);

    IF p."submitDeadline" > now_utc THEN
      IF unsubmitted > 0 THEN
        reminders := reminders + app_notify._enqueue(
          p."companyId", 'shift_deadline_reminder',
          'shift_deadline_reminder:' || p.id || ':' || floor(extract(epoch FROM p."submitDeadline"))::bigint::text,
          ids, 'シフト希望の提出期限が近づいています',
          p.store_name || 'の' || period_label || 'のシフト希望は、' || deadline_label || 'までに提出してください。',
          '/talmo/employee?tab=prefs');
      END IF;
    ELSE
      IF unsubmitted > 0 THEN
        closed := closed + app_notify._enqueue(
          p."companyId", 'shift_deadline_closed',
          'shift_deadline_closed:emp:' || p.id || ':' || floor(extract(epoch FROM p."submitDeadline"))::bigint::text,
          ids, 'シフト希望の提出期限を過ぎました',
          p.store_name || 'の' || period_label || 'のシフト希望の提出期限(' || deadline_label || ')を過ぎました。提出が必要な場合は店長へ連絡してください。',
          '/talmo/employee?tab=prefs');
      END IF;
      SELECT COALESCE(array_agg(m."userId" ORDER BY m."userId"), ARRAY[]::text[]) INTO mgr_ids
      FROM public.store_managers m WHERE m."companyId" = p."companyId" AND m."storeId" = p."storeId";
      IF COALESCE(array_length(mgr_ids, 1), 0) > 0 THEN
        closed := closed + app_notify._enqueue(
          p."companyId", 'shift_deadline_closed',
          'shift_deadline_closed:mgr:' || p.id || ':' || floor(extract(epoch FROM p."submitDeadline"))::bigint::text,
          mgr_ids, 'シフト希望の提出が締め切られました',
          p.store_name || 'の' || period_label || 'のシフト希望の提出期限(' || deadline_label || ')になりました。未提出は' || unsubmitted || '名です。',
          '/talmo/manager');
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('reminders', reminders, 'closed', closed);
END
$$;
REVOKE ALL ON FUNCTION app_notify.scan_shift_deadlines(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.scan_shift_deadlines(timestamptz) TO talmo_app;

-- メール送信ワーカー用: 送信対象を確保する(SKIP LOCKED。多重実行しても同じ配信を二重に確保しない)。
-- 宛先の暗号文(連絡先メール)もここでだけ返す。復号はアプリ(送信ワーカー)で行い、ログ・DBへ出さない
CREATE FUNCTION app_notify.claim_deliveries(p_now timestamptz, p_limit integer)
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
         COALESCE(c."encryptedEmail", i."encryptedEmail"),
         COALESCE(c."keyVersion", i."emailKeyVersion"),
         upd.attempts
  FROM upd
  LEFT JOIN public.notifications n ON n.id = upd."notificationId" AND n."companyId" = upd."companyId"
  LEFT JOIN public.user_contacts c ON c."userId" = upd."recipientUserId" AND c."companyId" = upd."companyId"
  LEFT JOIN public.account_invitations i ON i.id = upd."refId" AND upd."refKind" = 'account_invitation' AND i."companyId" = upd."companyId";
END
$$;
REVOKE ALL ON FUNCTION app_notify.claim_deliveries(timestamptz, integer) FROM PUBLIC;

-- 送信結果の記録。成功=sent(秘密リンクを消す)。失敗=間隔を空けて再試行、上限(5回)で failed(秘密リンクを消す)。
-- 'sending' の行だけを動かす(二重の完了報告・他の状態への巻き戻しを拒否する)
CREATE FUNCTION app_notify.finish_delivery(p_id text, p_now timestamptz, p_ok boolean, p_provider text, p_message_id text, p_error_code text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  d record;
  code text := CASE WHEN p_error_code ~ '^[a-z0-9_]{1,64}$' THEN p_error_code ELSE 'send_failed' END;
BEGIN
  SELECT * INTO d FROM public.notification_deliveries WHERE id = p_id AND status = 'sending' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'ignored'; END IF;
  IF p_ok THEN
    UPDATE public.notification_deliveries
    SET status = 'sent', "sentAt" = now_utc, provider = left(p_provider, 40), "providerMessageId" = left(p_message_id, 200),
        "secretPayload" = NULL, "secretKeyVersion" = NULL, "lockedAt" = NULL, "lastErrorCode" = NULL
    WHERE id = p_id;
    RETURN 'sent';
  END IF;
  IF d.attempts >= 5 THEN
    UPDATE public.notification_deliveries
    SET status = 'failed', "secretPayload" = NULL, "secretKeyVersion" = NULL, "lockedAt" = NULL, "lastErrorCode" = code, provider = left(p_provider, 40)
    WHERE id = p_id;
    RETURN 'failed';
  END IF;
  UPDATE public.notification_deliveries
  SET status = 'queued', "lockedAt" = NULL, "lastErrorCode" = code, provider = left(p_provider, 40),
      "nextAttemptAt" = now_utc + (CASE d.attempts WHEN 1 THEN interval '1 minute' WHEN 2 THEN interval '5 minutes' WHEN 3 THEN interval '30 minutes' ELSE interval '2 hours' END)
  WHERE id = p_id;
  RETURN 'retry';
END
$$;
REVOKE ALL ON FUNCTION app_notify.finish_delivery(text, timestamptz, boolean, text, text, text) FROM PUBLIC;

-- 宛先が使えない(連絡先が無い・復号不能・設定不備)ときに保留へ。再試行は給与担当の操作か、設定が整った後の自動再開
CREATE FUNCTION app_notify.block_delivery(p_id text, p_reason text)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_reason NOT IN ('provider_unconfigured', 'no_email') THEN RAISE EXCEPTION 'invalid reason' USING ERRCODE = '22023'; END IF;
  UPDATE public.notification_deliveries SET status = 'blocked', "blockedReason" = p_reason, "lockedAt" = NULL
  WHERE id = p_id AND status IN ('queued', 'sending');
END
$$;
REVOKE ALL ON FUNCTION app_notify.block_delivery(text, text) FROM PUBLIC;

-- メール送信の設定の有無を反映する。未設定: queued を blocked(provider_unconfigured)に。設定済み: それを queued に戻す(黙って成功扱いにしない)
CREATE FUNCTION app_notify.sync_provider_state(p_configured boolean)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE n integer;
BEGIN
  IF p_configured THEN
    UPDATE public.notification_deliveries SET status = 'queued', "blockedReason" = NULL, "nextAttemptAt" = CURRENT_TIMESTAMP
    WHERE channel = 'email' AND status = 'blocked' AND "blockedReason" = 'provider_unconfigured';
  ELSE
    UPDATE public.notification_deliveries SET status = 'blocked', "blockedReason" = 'provider_unconfigured'
    WHERE channel = 'email' AND status = 'queued';
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION app_notify.sync_provider_state(boolean) FROM PUBLIC;

-- 給与担当が、自法人の失敗・保留(宛先なし)のメールを再試行に戻す。秘密リンクが消えたもの(招待・再設定)は戻せない(再発行する)
CREATE FUNCTION app_notify.retry_delivery(p_id text)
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
REVOKE ALL ON FUNCTION app_notify.retry_delivery(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.retry_delivery(text) TO talmo_app;

-- 保持期間を過ぎた行の削除(定時実行から呼ぶ)
--   通知: 作成から180日(配信履歴は連動して削除) / 受信者のない秘密リンクメールの配信記録: 完了から30日
CREATE FUNCTION app_notify.purge_expired(p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  n1 integer; n2 integer;
BEGIN
  DELETE FROM public.notifications WHERE "expiresAt" <= now_utc;
  GET DIAGNOSTICS n1 = ROW_COUNT;
  DELETE FROM public.notification_deliveries
  WHERE "notificationId" IS NULL AND status IN ('sent', 'failed', 'expired', 'canceled') AND "updatedAt" <= now_utc - interval '30 days';
  GET DIAGNOSTICS n2 = ROW_COUNT;
  RETURN jsonb_build_object('notifications', n1, 'deliveries', n2);
END
$$;
REVOKE ALL ON FUNCTION app_notify.purge_expired(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.purge_expired(timestamptz) TO talmo_app;

CREATE FUNCTION app_notify.record_tick(p_now timestamptz, p_summary jsonb)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  INSERT INTO app_notify.scheduler_state (singleton, "lastTickAt", summary) VALUES (true, p_now, COALESCE(p_summary, '{}'::jsonb))
  ON CONFLICT (singleton) DO UPDATE SET "lastTickAt" = EXCLUDED."lastTickAt", summary = EXCLUDED.summary
$$;
REVOKE ALL ON FUNCTION app_notify.record_tick(timestamptz, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.record_tick(timestamptz, jsonb) TO talmo_app;

CREATE FUNCTION app_notify.last_tick()
RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT "lastTickAt" FROM app_notify.scheduler_state WHERE singleton $$;
REVOKE ALL ON FUNCTION app_notify.last_tick() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify.last_tick() TO talmo_app;

GRANT EXECUTE ON FUNCTION app_notify.claim_deliveries(timestamptz, integer) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_notify.finish_delivery(text, timestamptz, boolean, text, text, text) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_notify.block_delivery(text, text) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_notify.sync_provider_state(boolean) TO talmo_app;

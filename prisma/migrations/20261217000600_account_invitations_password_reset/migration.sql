-- TALMO: 従業員の招待・初期登録・パスワード再設定
-- 詳細: docs/TALMO_ACCOUNT_NOTIFICATIONS.md
-- 前提: 20261217000500_notification_outbox(メール送信outbox・連絡先・通知)
--
-- トークンの扱い(招待・再設定とも共通):
--   - 暗号学的乱数(32 byte)のワンタイムトークン。DBには SHA-256 のhashだけを保存する(平文は保存しない)。
--   - 期限(招待 48時間 / 再設定 30分)・単回使用・取消・再発行(旧トークンを同時に無効化)。1人(1従業員)につき有効なトークンは1つ(部分一意索引)。
--   - 使用は DB関数の中で行を FOR UPDATE ロックして原子的に消費する(同時使用は片方だけが成功。再利用は拒否)。
--   - アプリ通常ロール(talmo_app)は招待・再設定の表を SELECT だけできる(hash・暗号化メールの列は読めない)。作成・取消・消費はすべてDB関数経由。
-- DB関数(schema app_auth。すべて SECURITY DEFINER・search_path 固定・PUBLICの実行権限なし。talmo_app にだけ付与):
--   法人コンテキスト内(給与担当/店長): create_invitation / revoke_invitation / issue_password_reset / revoke_password_reset
--   未ログイン(トークンの所持だけが資格。法人コンテキスト前): inspect_invitation / accept_invitation / inspect_password_reset /
--                                                             complete_password_reset / request_password_reset
-- 退職(employees.status = 'resigned')になった従業員は、利用者を無効化(ログイン不可)し、未使用の招待・再設定を失効させる(トリガー)。

-- ---------------------------------------------------------------------
-- 店長/給与担当が、その従業員を管理できるか(RLS・DB関数の共通判定)
-- 給与担当: 自法人の全員。店長: 担当店舗に所属する従業員だけ。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth._can_manage_employee(p_company text, p_user text, p_employee text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT p_company IS NOT NULL AND p_user IS NOT NULL AND p_employee IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = p_user AND u."companyId" = p_company AND u."isActive"
      AND (
        u.role = 'payroll'
        OR (u.role = 'manager' AND EXISTS (
          SELECT 1 FROM public.employee_stores es
          JOIN public.store_managers m ON m."storeId" = es."storeId" AND m."companyId" = es."companyId"
          WHERE es."employeeId" = p_employee AND es."companyId" = p_company AND m."userId" = u.id
        ))
      )
  )
$$;
REVOKE ALL ON FUNCTION app_auth._can_manage_employee(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth._can_manage_employee(text, text, text) TO talmo_app;

-- ---------------------------------------------------------------------
-- account_invitations
-- ---------------------------------------------------------------------
CREATE TABLE "account_invitations" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "encryptedEmail" TEXT,
    "emailKeyVersion" INTEGER,
    "emailRegistered" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "revokeReason" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "acceptedUserId" TEXT,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "account_invitations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "account_invitations_role_check" CHECK ("role" IN ('employee', 'manager')),
    CONSTRAINT "account_invitations_token_hash_check" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "account_invitations_expiry_check" CHECK ("expiresAt" > "createdAt"),
    CONSTRAINT "account_invitations_attempts_check" CHECK ("failedAttempts" BETWEEN 0 AND 10),
    CONSTRAINT "account_invitations_terminal_check" CHECK (NOT ("acceptedAt" IS NOT NULL AND "revokedAt" IS NOT NULL)),
    CONSTRAINT "account_invitations_accepted_check" CHECK (("acceptedAt" IS NULL) = ("acceptedUserId" IS NULL)),
    CONSTRAINT "account_invitations_revoke_reason_check" CHECK (
      ("revokedAt" IS NULL AND "revokeReason" IS NULL)
      OR ("revokedAt" IS NOT NULL AND "revokeReason" IN ('revoked', 'reissued', 'accepted_elsewhere', 'locked', 'resigned'))
    ),
    -- メールは暗号文だけ(平文を保存させない)。鍵版と対で持つ
    CONSTRAINT "account_invitations_email_check" CHECK (
      ("encryptedEmail" IS NULL AND "emailKeyVersion" IS NULL AND NOT "emailRegistered")
      OR ("emailKeyVersion" >= 1 AND "emailRegistered" AND length("encryptedEmail") BETWEEN 40 AND 2000
          AND "encryptedEmail" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$')
    )
);
CREATE UNIQUE INDEX "account_invitations_tokenHash_key" ON "account_invitations"("tokenHash");
CREATE UNIQUE INDEX "account_invitations_id_companyId_key" ON "account_invitations"("id", "companyId");
CREATE INDEX "account_invitations_companyId_createdAt_idx" ON "account_invitations"("companyId", "createdAt" DESC);
CREATE INDEX "account_invitations_employeeId_companyId_idx" ON "account_invitations"("employeeId", "companyId");
-- 1人の従業員につき、有効(未使用・未取消)な招待は同時に1つだけ
CREATE UNIQUE INDEX "account_invitations_one_open_per_employee" ON "account_invitations"("employeeId") WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL;
ALTER TABLE "account_invitations" ADD CONSTRAINT "account_invitations_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "account_invitations" ADD CONSTRAINT "account_invitations_acceptedUserId_companyId_fkey" FOREIGN KEY ("acceptedUserId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- password_reset_tokens
-- ---------------------------------------------------------------------
CREATE TABLE "password_reset_tokens" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokeReason" TEXT,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "password_reset_tokens_origin_check" CHECK ("origin" IN ('self', 'admin')),
    CONSTRAINT "password_reset_tokens_token_hash_check" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "password_reset_tokens_expiry_check" CHECK ("expiresAt" > "createdAt"),
    CONSTRAINT "password_reset_tokens_terminal_check" CHECK (NOT ("usedAt" IS NOT NULL AND "revokedAt" IS NOT NULL)),
    CONSTRAINT "password_reset_tokens_origin_actor_check" CHECK (("origin" = 'admin') = ("createdById" IS NOT NULL)),
    CONSTRAINT "password_reset_tokens_revoke_reason_check" CHECK (
      ("revokedAt" IS NULL AND "revokeReason" IS NULL)
      OR ("revokedAt" IS NOT NULL AND "revokeReason" IN ('revoked', 'reissued', 'used_elsewhere', 'deactivated'))
    )
);
CREATE UNIQUE INDEX "password_reset_tokens_tokenHash_key" ON "password_reset_tokens"("tokenHash");
CREATE INDEX "password_reset_tokens_companyId_createdAt_idx" ON "password_reset_tokens"("companyId", "createdAt" DESC);
CREATE INDEX "password_reset_tokens_userId_companyId_createdAt_idx" ON "password_reset_tokens"("userId", "companyId", "createdAt" DESC);
CREATE UNIQUE INDEX "password_reset_tokens_one_open_per_user" ON "password_reset_tokens"("userId") WHERE "usedAt" IS NULL AND "revokedAt" IS NULL;
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_userId_companyId_fkey" FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 法人整合・不変条件
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_invitations', 'password_reset_tokens'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (length("companyId") > 0)', t, t || '_company_nonempty');
    EXECUTE format('CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.%I FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change()', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', t);
  END LOOP;
END $$;
-- 操作者(外部キーを張らない参照)は同じ法人の利用者に限る
CREATE TRIGGER trg_same_company_refs BEFORE INSERT OR UPDATE ON public.account_invitations
  FOR EACH ROW EXECUTE FUNCTION app_guard.assert_same_company('createdById:users', 'revokedById:users');
CREATE TRIGGER trg_same_company_refs BEFORE INSERT OR UPDATE ON public.password_reset_tokens
  FOR EACH ROW EXECUTE FUNCTION app_guard.assert_same_company('createdById:users');

-- 消費済み・取消済みのトークンは変更できない(使用済みの再利用・取消の取消を、所有者の更新も含めて拒否)
CREATE FUNCTION app_guard.token_terminal_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (to_jsonb(OLD) ->> 'acceptedAt') IS NOT NULL OR (to_jsonb(OLD) ->> 'usedAt') IS NOT NULL OR (to_jsonb(OLD) ->> 'revokedAt') IS NOT NULL THEN
    RAISE EXCEPTION 'a used or revoked token cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW."tokenHash" IS DISTINCT FROM OLD."tokenHash" THEN
    RAISE EXCEPTION 'a token hash cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.token_terminal_guard() FROM PUBLIC;
CREATE TRIGGER trg_token_terminal_guard BEFORE UPDATE ON public.account_invitations FOR EACH ROW EXECUTE FUNCTION app_guard.token_terminal_guard();
CREATE TRIGGER trg_token_terminal_guard BEFORE UPDATE ON public.password_reset_tokens FOR EACH ROW EXECUTE FUNCTION app_guard.token_terminal_guard();

-- ---------------------------------------------------------------------
-- RLS と権限: SELECT だけ(hash・暗号化メールの列は除く)。給与担当は自法人の全件、店長は担当店舗の従業員の分
-- ---------------------------------------------------------------------
CREATE POLICY manage_read ON public.account_invitations FOR SELECT TO talmo_app
  USING ("companyId" = app_auth.current_company_id() AND app_auth._can_manage_employee("companyId", app_auth.current_user_id(), "employeeId"));
GRANT SELECT ("id", "companyId", "employeeId", "role", "emailRegistered", "createdById", "createdAt", "expiresAt", "revokedAt", "revokedById", "revokeReason", "acceptedAt", "acceptedUserId", "failedAttempts")
  ON public.account_invitations TO talmo_app;

CREATE POLICY manage_read ON public.password_reset_tokens FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND EXISTS (
      SELECT 1 FROM public.users t
      WHERE t.id = password_reset_tokens."userId" AND t."companyId" = password_reset_tokens."companyId"
        AND (
          EXISTS (SELECT 1 FROM public.users a WHERE a.id = app_auth.current_user_id() AND a."companyId" = t."companyId" AND a."isActive" AND a.role = 'payroll')
          OR (t.role = 'employee' AND t."employeeId" IS NOT NULL AND app_auth._can_manage_employee(t."companyId", app_auth.current_user_id(), t."employeeId"))
        )
    )
  );
GRANT SELECT ("id", "companyId", "userId", "origin", "createdById", "createdAt", "expiresAt", "usedAt", "revokedAt", "revokeReason")
  ON public.password_reset_tokens TO talmo_app;

-- 店長にも、担当店舗の従業員の招待・再設定メールの配信状態(件名・状態だけ。暗号文は列権限で読めない)を見せる
CREATE POLICY manager_token_mail_read ON public.notification_deliveries FOR SELECT TO talmo_app
  USING (
    "companyId" = app_auth.current_company_id()
    AND kind IN ('account_invitation', 'password_reset') AND "recipientEmployeeId" IS NOT NULL
    AND app_auth._can_manage_employee("companyId", app_auth.current_user_id(), "recipientEmployeeId")
  );

-- ---------------------------------------------------------------------
-- 退職 → ログイン不可(利用者を無効化)・未使用の招待/再設定を失効
-- ---------------------------------------------------------------------
CREATE FUNCTION app_guard.resign_deactivates_user() RETURNS trigger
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
REVOKE ALL ON FUNCTION app_guard.resign_deactivates_user() FROM PUBLIC;
CREATE TRIGGER trg_resign_deactivates_user AFTER UPDATE OF status ON public.employees
  FOR EACH ROW EXECUTE FUNCTION app_guard.resign_deactivates_user();
-- 既に退職済みの従業員に紐付く有効な利用者は、同じ扱いにする(以後ログイン不可)
UPDATE public.users u SET "isActive" = false
  WHERE u."isActive" AND u."employeeId" IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.employees e WHERE e.id = u."employeeId" AND e."companyId" = u."companyId" AND e.status = 'resigned');

-- ---------------------------------------------------------------------
-- 内部ヘルパー: 秘密リンクメールの取消(キュー中の配信を取消し、暗号文を消す)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_notify._cancel_secret_mail(p_company text, p_ref_kind text, p_ref_ids text[])
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  UPDATE public.notification_deliveries
  SET status = 'canceled', "blockedReason" = NULL, "secretPayload" = NULL, "secretKeyVersion" = NULL, "lockedAt" = NULL
  WHERE "companyId" = p_company AND "refKind" = p_ref_kind AND "refId" = ANY (p_ref_ids) AND status IN ('queued', 'sending', 'blocked')
$$;
REVOKE ALL ON FUNCTION app_notify._cancel_secret_mail(text, text, text[]) FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 招待の作成(給与担当/店長)。旧い有効な招待は同時に取り消す(再発行)。返り値は状態コード
--   ok | employee_not_found | forbidden | employee_inactive | has_user
-- メール(暗号文)と送信用の秘密リンク(暗号文)が渡されたときだけ、メールをoutboxに積む
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.create_invitation(
  p_id text, p_employee_id text, p_role text, p_hash text, p_now timestamptz,
  p_enc_email text, p_email_kv integer, p_reuse_email boolean, p_subject text, p_body text, p_cipher text, p_cipher_kv integer
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  actor_role text;
  e record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  exp timestamp := (p_now AT TIME ZONE 'UTC') + interval '48 hours';
  old_ids text[];
  enc_email text := p_enc_email;
  email_kv integer := p_email_kv;
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT role INTO actor_role FROM public.users WHERE id = u AND "companyId" = c AND "isActive";
  IF actor_role IS NULL OR actor_role NOT IN ('payroll', 'manager') THEN RETURN 'forbidden'; END IF;
  IF p_role NOT IN ('employee', 'manager') OR (actor_role = 'manager' AND p_role <> 'employee') THEN RETURN 'forbidden'; END IF;
  SELECT * INTO e FROM public.employees WHERE id = p_employee_id AND "companyId" = c FOR UPDATE;
  IF NOT FOUND OR NOT app_auth._can_manage_employee(c, u, e.id) THEN RETURN 'employee_not_found'; END IF; -- 別法人・担当外は存在を区別しない
  IF e.status <> 'active' THEN RETURN 'employee_inactive'; END IF;
  IF EXISTS (SELECT 1 FROM public.users WHERE "employeeId" = e.id AND "companyId" = c) THEN RETURN 'has_user'; END IF;

  -- 再発行: 宛先を指定し直さない場合は、直近の招待のメール(暗号文。AADは法人+従業員で同じ)を引き継ぐ
  IF enc_email IS NULL AND p_reuse_email THEN
    SELECT "encryptedEmail", "emailKeyVersion" INTO enc_email, email_kv FROM public.account_invitations
      WHERE "employeeId" = e.id AND "companyId" = c AND "encryptedEmail" IS NOT NULL ORDER BY "createdAt" DESC LIMIT 1;
  END IF;
  SELECT COALESCE(array_agg(id), ARRAY[]::text[]) INTO old_ids FROM public.account_invitations
    WHERE "employeeId" = e.id AND "companyId" = c AND "acceptedAt" IS NULL AND "revokedAt" IS NULL;
  UPDATE public.account_invitations SET "revokedAt" = now_utc, "revokedById" = u, "revokeReason" = 'reissued'
    WHERE id = ANY (old_ids);
  PERFORM app_notify._cancel_secret_mail(c, 'account_invitation', old_ids);

  INSERT INTO public.account_invitations (id, "companyId", "employeeId", role, "tokenHash", "encryptedEmail", "emailKeyVersion", "emailRegistered", "createdById", "createdAt", "expiresAt")
  VALUES (p_id, c, e.id, p_role, p_hash, enc_email, CASE WHEN enc_email IS NULL THEN NULL ELSE email_kv END, enc_email IS NOT NULL, u, now_utc, exp);

  IF enc_email IS NOT NULL AND p_cipher IS NOT NULL THEN
    PERFORM app_notify._enqueue_secret_mail(c, 'account_invitation', NULL, e.id, 'account_invitation', p_id, p_subject, p_body, p_cipher, p_cipher_kv, exp);
  END IF;
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'invitation_create', 'AccountInvitation', p_id,
          'role=' || p_role || ' email=' || CASE WHEN enc_email IS NULL THEN 'none' WHEN p_cipher IS NULL THEN 'stored' ELSE 'queued' END || ' reissued=' || COALESCE(array_length(old_ids, 1), 0));
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.create_invitation(text, text, text, text, timestamptz, text, integer, boolean, text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.create_invitation(text, text, text, text, timestamptz, text, integer, boolean, text, text, text, integer) TO talmo_app;

-- 招待の取消。ok | not_found | not_open
CREATE FUNCTION app_auth.revoke_invitation(p_id text, p_now timestamptz)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  i record;
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO i FROM public.account_invitations WHERE id = p_id AND "companyId" = c FOR UPDATE;
  IF NOT FOUND OR NOT app_auth._can_manage_employee(c, u, i."employeeId") THEN RETURN 'not_found'; END IF;
  IF i."acceptedAt" IS NOT NULL OR i."revokedAt" IS NOT NULL THEN RETURN 'not_open'; END IF;
  UPDATE public.account_invitations SET "revokedAt" = (p_now AT TIME ZONE 'UTC'), "revokedById" = u, "revokeReason" = 'revoked' WHERE id = p_id;
  PERFORM app_notify._cancel_secret_mail(c, 'account_invitation', ARRAY[p_id]);
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'invitation_revoke', 'AccountInvitation', p_id, NULL);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.revoke_invitation(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.revoke_invitation(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 招待の確認(未ログイン。トークンのhashだけが資格)。状態と、画面に出す最小限の情報だけを返す
--   status: valid | used | revoked | expired | invalid
--   verifierKind: birth_date | employee_number | none(本人確認に使う登録情報。値は返さない)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.inspect_invitation(p_hash text, p_now timestamptz)
RETURNS TABLE (status text, "employeeName" text, "verifierKind" text, role text, "emailRegistered" boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  i record;
  e record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
BEGIN
  SELECT * INTO i FROM public.account_invitations WHERE "tokenHash" = p_hash;
  IF NOT FOUND THEN RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text, NULL::text, NULL::boolean; RETURN; END IF;
  SELECT * INTO e FROM public.employees WHERE id = i."employeeId" AND "companyId" = i."companyId";
  IF i."acceptedAt" IS NOT NULL THEN RETURN QUERY SELECT 'used'::text, NULL::text, NULL::text, NULL::text, NULL::boolean; RETURN; END IF;
  IF i."revokedAt" IS NOT NULL OR NOT FOUND OR e.status <> 'active'
     OR EXISTS (SELECT 1 FROM public.users WHERE "employeeId" = e.id AND "companyId" = e."companyId") THEN
    RETURN QUERY SELECT 'revoked'::text, NULL::text, NULL::text, NULL::text, NULL::boolean; RETURN;
  END IF;
  IF i."expiresAt" <= now_utc THEN RETURN QUERY SELECT 'expired'::text, NULL::text, NULL::text, NULL::text, NULL::boolean; RETURN; END IF;
  RETURN QUERY SELECT 'valid'::text, e.name,
    CASE WHEN e."birthDate" IS NOT NULL THEN 'birth_date' WHEN COALESCE(btrim(e."employeeNumber"), '') <> '' THEN 'employee_number' ELSE 'none' END,
    i.role, i."emailRegistered";
END
$$;
REVOKE ALL ON FUNCTION app_auth.inspect_invitation(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.inspect_invitation(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 招待の受諾(未ログイン)。行ロックで原子的に消費する。返り値:
--   ok | invalid | used | revoked | expired | verify_failed | locked | login_taken
-- 本人確認(生年月日 or 従業員番号。登録があるほう)に5回失敗すると招待は失効(locked)する
-- 成功時: 従業員に紐付く利用者を作成 / 連絡先メールを登録(招待メールを実際に送信済みなら「確認済み」)/ 同じ従業員の他の招待を失効 /
--         通知のメール設定(任意)/ 監査ログ。パスワードは呼び出し側が bcrypt でhash化したものを受け取る(平文は渡らない)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.accept_invitation(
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
    ok := lower(btrim(e."employeeNumber")) = lower(btrim(COALESCE(p_verifier, '')));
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

-- ---------------------------------------------------------------------
-- パスワード再設定(管理者の発行)。返り値:
--   ok_mail(メールをoutboxへ) | ok_link(連絡先メールなし。リンクの共有だけ) | not_found | forbidden | inactive
-- 旧い有効なトークンは同時に失効する(再発行)。
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.issue_password_reset(
  p_id text, p_user_id text, p_hash text, p_now timestamptz, p_subject text, p_body text, p_cipher text, p_cipher_kv integer
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  actor_role text;
  t record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  exp timestamp := (p_now AT TIME ZONE 'UTC') + interval '30 minutes';
  old_ids text[];
  has_contact boolean;
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT role INTO actor_role FROM public.users WHERE id = u AND "companyId" = c AND "isActive";
  IF actor_role IS NULL OR actor_role NOT IN ('payroll', 'manager') THEN RETURN 'forbidden'; END IF;
  SELECT * INTO t FROM public.users WHERE id = p_user_id AND "companyId" = c FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF actor_role = 'manager' AND (t.role <> 'employee' OR t."employeeId" IS NULL OR NOT app_auth._can_manage_employee(c, u, t."employeeId")) THEN
    RETURN 'not_found'; -- 担当外は存在を区別しない
  END IF;
  IF NOT t."isActive" OR (t."employeeId" IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.employees e WHERE e.id = t."employeeId" AND e."companyId" = c AND e.status = 'resigned')) THEN
    RETURN 'inactive';
  END IF;

  SELECT COALESCE(array_agg(id), ARRAY[]::text[]) INTO old_ids FROM public.password_reset_tokens
    WHERE "userId" = t.id AND "companyId" = c AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  UPDATE public.password_reset_tokens SET "revokedAt" = now_utc, "revokeReason" = 'reissued' WHERE id = ANY (old_ids);
  PERFORM app_notify._cancel_secret_mail(c, 'password_reset', old_ids);

  INSERT INTO public.password_reset_tokens (id, "companyId", "userId", "tokenHash", origin, "createdById", "createdAt", "expiresAt")
  VALUES (p_id, c, t.id, p_hash, 'admin', u, now_utc, exp);

  has_contact := EXISTS (SELECT 1 FROM public.user_contacts WHERE "userId" = t.id AND "companyId" = c);
  IF has_contact AND p_cipher IS NOT NULL THEN
    PERFORM app_notify._enqueue_secret_mail(c, 'password_reset', t.id, t."employeeId", 'password_reset', p_id, p_subject, p_body, p_cipher, p_cipher_kv, exp);
  END IF;
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'password_reset_issue', 'User', t.id, 'tokenId=' || p_id || ' email=' || CASE WHEN has_contact THEN 'queued' ELSE 'none' END);
  RETURN CASE WHEN has_contact THEN 'ok_mail' ELSE 'ok_link' END;
END
$$;
REVOKE ALL ON FUNCTION app_auth.issue_password_reset(text, text, text, timestamptz, text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.issue_password_reset(text, text, text, timestamptz, text, text, text, integer) TO talmo_app;

-- 再設定リンクの取消(管理者)。ok | not_found | not_open
CREATE FUNCTION app_auth.revoke_password_reset(p_user_id text, p_now timestamptz)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  c text := app_auth.current_company_id();
  u text := app_auth.current_user_id();
  actor_role text;
  t record;
  ids text[];
BEGIN
  IF c IS NULL OR u IS NULL THEN RAISE EXCEPTION 'tenant user context is required' USING ERRCODE = '42501'; END IF;
  SELECT role INTO actor_role FROM public.users WHERE id = u AND "companyId" = c AND "isActive";
  IF actor_role IS NULL OR actor_role NOT IN ('payroll', 'manager') THEN RETURN 'not_found'; END IF;
  SELECT * INTO t FROM public.users WHERE id = p_user_id AND "companyId" = c;
  IF NOT FOUND OR (actor_role = 'manager' AND (t.role <> 'employee' OR t."employeeId" IS NULL OR NOT app_auth._can_manage_employee(c, u, t."employeeId"))) THEN
    RETURN 'not_found';
  END IF;
  SELECT COALESCE(array_agg(id), ARRAY[]::text[]) INTO ids FROM public.password_reset_tokens
    WHERE "userId" = t.id AND "companyId" = c AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  IF COALESCE(array_length(ids, 1), 0) = 0 THEN RETURN 'not_open'; END IF;
  UPDATE public.password_reset_tokens SET "revokedAt" = (p_now AT TIME ZONE 'UTC'), "revokeReason" = 'revoked' WHERE id = ANY (ids);
  PERFORM app_notify._cancel_secret_mail(c, 'password_reset', ids);
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, c, u, 'password_reset_revoke', 'User', t.id, NULL);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app_auth.revoke_password_reset(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.revoke_password_reset(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- パスワード再設定の本人申請(未ログイン)。ログインIDから、有効な利用者で連絡先メールがあるときだけトークンとメールを作る。
-- 返り値なし(呼び出し側は存在の有無を知らない = 常に同じ応答にできる)。申請は1人あたり1時間に3回まで(超過は黙って何もしない)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_auth.request_password_reset(
  p_login text, p_id text, p_hash text, p_now timestamptz, p_subject text, p_body text, p_cipher text, p_cipher_kv integer
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  t record;
  now_utc timestamp := (p_now AT TIME ZONE 'UTC');
  exp timestamp := (p_now AT TIME ZONE 'UTC') + interval '30 minutes';
  old_ids text[];
BEGIN
  -- 完全一致を優先し、なければ大文字小文字を区別せず(登録時は小文字に正規化して保存するため)1件だけ一致する場合に限る
  SELECT * INTO t FROM public.users WHERE "loginId" = p_login AND "isActive" FOR UPDATE;
  IF NOT FOUND THEN
    IF (SELECT count(*) FROM public.users WHERE lower("loginId") = lower(p_login)) <> 1 THEN RETURN; END IF;
    SELECT * INTO t FROM public.users WHERE lower("loginId") = lower(p_login) AND "isActive" FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  IF t."employeeId" IS NOT NULL AND EXISTS (SELECT 1 FROM public.employees e WHERE e.id = t."employeeId" AND e."companyId" = t."companyId" AND e.status = 'resigned') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_contacts WHERE "userId" = t.id AND "companyId" = t."companyId") THEN RETURN; END IF;
  -- 本人申請の回数制限は、本人申請(origin=self)だけを数える(管理者の発行で本人の申請枠が減らない)
  IF (SELECT count(*) FROM public.password_reset_tokens WHERE "userId" = t.id AND origin = 'self' AND "createdAt" > now_utc - interval '1 hour') >= 3 THEN RETURN; END IF;
  -- 有効なリンクがすでにあるときは、それを残して何もしない(第三者の申請で、管理者が発行したリンクや本人宛のリンクを無効化・置換させない)
  IF EXISTS (SELECT 1 FROM public.password_reset_tokens WHERE "userId" = t.id AND "usedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > now_utc) THEN RETURN; END IF;
  -- 期限切れで未処理の古い行は、一意制約(有効は1件)を満たすため取り消しておく
  SELECT COALESCE(array_agg(id), ARRAY[]::text[]) INTO old_ids FROM public.password_reset_tokens
    WHERE "userId" = t.id AND "usedAt" IS NULL AND "revokedAt" IS NULL;
  UPDATE public.password_reset_tokens SET "revokedAt" = now_utc, "revokeReason" = 'reissued' WHERE id = ANY (old_ids);
  PERFORM app_notify._cancel_secret_mail(t."companyId", 'password_reset', old_ids);

  INSERT INTO public.password_reset_tokens (id, "companyId", "userId", "tokenHash", origin, "createdAt", "expiresAt")
  VALUES (p_id, t."companyId", t.id, p_hash, 'self', now_utc, exp);
  PERFORM app_notify._enqueue_secret_mail(t."companyId", 'password_reset', t.id, t."employeeId", 'password_reset', p_id, p_subject, p_body, p_cipher, p_cipher_kv, exp);
  INSERT INTO public.audit_logs (id, "companyId", "userId", action, "targetType", "targetId", detail)
  VALUES (gen_random_uuid()::text, t."companyId", t.id, 'password_reset_request', 'User', t.id, 'tokenId=' || p_id);
END
$$;
REVOKE ALL ON FUNCTION app_auth.request_password_reset(text, text, text, timestamptz, text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.request_password_reset(text, text, text, timestamptz, text, text, text, integer) TO talmo_app;

-- 再設定リンクの確認(未ログイン)。status: valid | used | revoked | expired | invalid。有効なときだけログインIDを返す
CREATE FUNCTION app_auth.inspect_password_reset(p_hash text, p_now timestamptz)
RETURNS TABLE (status text, "loginId" text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  t record;
  u record;
BEGIN
  SELECT * INTO t FROM public.password_reset_tokens WHERE "tokenHash" = p_hash;
  IF NOT FOUND THEN RETURN QUERY SELECT 'invalid'::text, NULL::text; RETURN; END IF;
  IF t."usedAt" IS NOT NULL THEN RETURN QUERY SELECT 'used'::text, NULL::text; RETURN; END IF;
  SELECT * INTO u FROM public.users WHERE id = t."userId" AND "companyId" = t."companyId";
  IF t."revokedAt" IS NOT NULL OR NOT FOUND OR NOT u."isActive" THEN RETURN QUERY SELECT 'revoked'::text, NULL::text; RETURN; END IF;
  IF t."expiresAt" <= (p_now AT TIME ZONE 'UTC') THEN RETURN QUERY SELECT 'expired'::text, NULL::text; RETURN; END IF;
  RETURN QUERY SELECT 'valid'::text, u."loginId";
END
$$;
REVOKE ALL ON FUNCTION app_auth.inspect_password_reset(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.inspect_password_reset(text, timestamptz) TO talmo_app;

-- 再設定の完了(未ログイン)。行ロックで原子的に消費する。返り値: ok | invalid | used | revoked | expired | inactive
-- パスワードhashの更新により、既存のセッション(hash由来の識別子で検証)はすべて無効になる。他の有効なトークンは失効、
-- セキュリティ通知(パスワード変更。オプトアウト不可)を積む。再設定メールが実際に送信済みなら、連絡先を確認済みにする
CREATE FUNCTION app_auth.complete_password_reset(p_hash text, p_now timestamptz, p_password_hash text)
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

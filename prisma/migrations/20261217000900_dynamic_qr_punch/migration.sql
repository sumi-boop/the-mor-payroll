-- TALMO: 動的QR打刻(店舗の共用端末に表示するQR → 従業員がスマホで読み取って本人が確定する)
-- 詳細: docs/TALMO_QR_PUNCH.md
--
-- 追加するもの:
--   punch_display_sessions : QR表示セッション(店舗の共用端末ごと)。最長12時間。停止(revokedAt)で即時失効。
--                            端末が持つ「表示専用の資格」は乱数トークンで、DBにはそのSHA-256 hashだけを保存する(トークン自体は保存しない)。
--   punch_reviews          : 公開シフトの時刻から60分を超える打刻・シフトのない打刻の「店長確認」待ち。勤怠の締めを止める。
--   time_events."deviceSessionId" : 打刻を確定したときに使った表示セッション(=店舗端末ID。監査に記録する)。
--   app_punch              : 表示端末の認証と、セッションの有効性判定(発行者が権限を失っていないかも含む)のSECURITY DEFINER関数。
--
-- 権限(DBでも強制。アプリ通常ロール talmo_app で書くとき):
--   - 表示セッションの作成: 検証済みの利用者本人が、同じ法人の有効な「給与担当」か、その店舗の「店長」であること。
--   - 表示セッションの更新: 停止(revokedAt / revokedById)だけ。同じ権限の利用者だけ。
--   - 打刻(time_events の INSERT): 有効な表示セッション(同じ法人・同じ店舗・停止/期限切れでない・発行者が権限を保持)が必須。
--     QRを使わない直接の打刻は、サービスのバグ・乗っ取りがあっても、DBが拒否する。
--   - 打刻確認(punch_reviews の確定): その店舗の店長だけ。理由・対象は変えられない。
--   マイグレーション/バッチ/管理ロール(talmo_app 以外)には適用しない(初期投入・移行用)。
-- 追加のみ。既存の行・RLS・権限は変更しない(time_events には列を1つ足し、INSERTのトリガーを足すだけ)。

CREATE SCHEMA IF NOT EXISTS app_punch;
REVOKE ALL ON SCHEMA app_punch FROM PUBLIC;
GRANT USAGE ON SCHEMA app_punch TO talmo_app;

-- ---------------------------------------------------------------------
-- 1. 表
-- ---------------------------------------------------------------------
CREATE TABLE "punch_display_sessions" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "issuedById" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,

    CONSTRAINT "punch_display_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "punch_display_sessions_token_hash_check" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
    -- 表示セッションは最長12時間
    CONSTRAINT "punch_display_sessions_lifetime_check" CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '12 hours')
);
CREATE UNIQUE INDEX "punch_display_sessions_tokenHash_key" ON "punch_display_sessions"("tokenHash");
CREATE INDEX "punch_display_sessions_companyId_storeId_expiresAt_idx" ON "punch_display_sessions"("companyId", "storeId", "expiresAt");
ALTER TABLE "punch_display_sessions" ADD CONSTRAINT "punch_display_sessions_storeId_companyId_fkey"
  FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "punch_reviews" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "timeEventId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "workDate" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "deviationMinutes" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "punch_reviews_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "punch_reviews_reason_check" CHECK ("reason" IN ('no_shift', 'out_of_window')),
    CONSTRAINT "punch_reviews_status_check" CHECK ("status" IN ('pending', 'confirmed')),
    CONSTRAINT "punch_reviews_decision_check" CHECK (("status" = 'pending') = ("decidedById" IS NULL AND "decidedAt" IS NULL))
);
CREATE UNIQUE INDEX "punch_reviews_timeEventId_key" ON "punch_reviews"("timeEventId");
CREATE INDEX "punch_reviews_companyId_storeId_status_idx" ON "punch_reviews"("companyId", "storeId", "status");
ALTER TABLE "punch_reviews" ADD CONSTRAINT "punch_reviews_timeEventId_fkey"
  FOREIGN KEY ("timeEventId") REFERENCES "time_events"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "punch_reviews" ADD CONSTRAINT "punch_reviews_employeeId_companyId_fkey"
  FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "punch_reviews" ADD CONSTRAINT "punch_reviews_storeId_companyId_fkey"
  FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "time_events" ADD COLUMN "deviceSessionId" TEXT;
ALTER TABLE "time_events" ADD CONSTRAINT "time_events_deviceSessionId_fkey"
  FOREIGN KEY ("deviceSessionId") REFERENCES "punch_display_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "time_events_deviceSessionId_idx" ON "time_events"("deviceSessionId");

-- ---------------------------------------------------------------------
-- 2. 法人の整合(他のテナント表と同じ)・RLS・権限
-- ---------------------------------------------------------------------
ALTER TABLE public.punch_display_sessions ADD CONSTRAINT punch_display_sessions_company_nonempty CHECK (length("companyId") > 0);
ALTER TABLE public.punch_reviews ADD CONSTRAINT punch_reviews_company_nonempty CHECK (length("companyId") > 0);

CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.punch_display_sessions FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.punch_reviews FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();
CREATE TRIGGER trg_same_company_refs BEFORE INSERT OR UPDATE ON public.punch_display_sessions
  FOR EACH ROW EXECUTE FUNCTION app_guard.assert_same_company('issuedById:users', 'revokedById:users');
CREATE TRIGGER trg_same_company_refs BEFORE INSERT OR UPDATE ON public.punch_reviews
  FOR EACH ROW EXECUTE FUNCTION app_guard.assert_same_company('timeEventId:time_events', 'decidedById:users');

ALTER TABLE public.punch_display_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.punch_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.punch_display_sessions FOR ALL TO talmo_app
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation ON public.punch_reviews FOR ALL TO talmo_app
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation_batch ON public.punch_display_sessions FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation_batch ON public.punch_reviews FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());

REVOKE ALL ON public.punch_display_sessions, public.punch_reviews FROM PUBLIC;
-- アプリ: 追加・参照と、列限定の更新(停止 / 確認)だけ。DELETEなし。tokenHash はアプリから読めるが、トークンの原本は保存していない
GRANT SELECT, INSERT ON public.punch_display_sessions, public.punch_reviews TO talmo_app;
GRANT UPDATE ("revokedAt", "revokedById") ON public.punch_display_sessions TO talmo_app;
GRANT UPDATE ("status", "decidedById", "decidedAt", "decisionNote") ON public.punch_reviews TO talmo_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.punch_display_sessions, public.punch_reviews TO talmo_batch;

-- ---------------------------------------------------------------------
-- 3. セッションの有効性(SECURITY DEFINER。RLSの外で、発行者の権限まで含めて判定する)
-- ---------------------------------------------------------------------
-- 返す理由: revoked(停止) / expired(期限切れ) / not_started(開始前) / issuer_unauthorized(発行者が無効・権限喪失) / NULL(有効)
-- 発行者の権限: 同じ法人の有効な利用者で、給与担当、またはこの店舗の店長のまま。
CREATE FUNCTION app_punch.session_state(p_id text, p_at timestamptz)
RETURNS TABLE (company_id text, store_id text, store_name text, expires_at_ms double precision, valid boolean, reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT s."companyId", s."storeId", st.name,
         (extract(epoch FROM (s."expiresAt" AT TIME ZONE 'UTC')) * 1000)::double precision,
         r.reason IS NULL, r.reason
  FROM public.punch_display_sessions s
  JOIN public.stores st ON st.id = s."storeId" AND st."companyId" = s."companyId"
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN s."revokedAt" IS NOT NULL AND s."revokedAt" <= (p_at AT TIME ZONE 'UTC') THEN 'revoked'
      WHEN (p_at AT TIME ZONE 'UTC') >= s."expiresAt" THEN 'expired'
      WHEN (p_at AT TIME ZONE 'UTC') < s."createdAt" THEN 'not_started'
      WHEN NOT EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = s."issuedById" AND u."companyId" = s."companyId" AND u."isActive"
          AND (
            u.role = 'payroll'
            OR (u.role = 'manager' AND EXISTS (
              SELECT 1 FROM public.store_managers m
              WHERE m."userId" = u.id AND m."storeId" = s."storeId" AND m."companyId" = s."companyId"
            ))
          )
      ) THEN 'issuer_unauthorized'
      ELSE NULL
    END AS reason
  ) r
  WHERE s.id = p_id
$$;

-- 表示端末のトークン(hash)から、セッションを1件引く。法人コンテキストの前に必要な唯一のRLS越え読取(認証用)。
CREATE FUNCTION app_punch.authenticate_display(p_token_hash text, p_at timestamptz)
RETURNS TABLE (session_id text, company_id text, store_id text, store_name text, expires_at_ms double precision, valid boolean, reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT s.id, st.company_id, st.store_id, st.store_name, st.expires_at_ms, st.valid, st.reason
  FROM public.punch_display_sessions s
  CROSS JOIN LATERAL app_punch.session_state(s.id, p_at) st
  WHERE s."tokenHash" = p_token_hash
$$;

REVOKE ALL ON FUNCTION app_punch.session_state(text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_punch.authenticate_display(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_punch.session_state(text, timestamptz) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_punch.authenticate_display(text, timestamptz) TO talmo_app;

-- ---------------------------------------------------------------------
-- 4. トリガー(アプリ通常ロール talmo_app のときだけ検査する)
-- ---------------------------------------------------------------------
-- 4a. 表示セッション: 作成=給与担当または担当店長の本人 / 更新=停止だけ
CREATE FUNCTION app_guard.punch_display_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user <> 'talmo_app' THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = app_auth.current_user_id() AND u."companyId" = NEW."companyId" AND u."isActive"
      AND (
        u.role = 'payroll'
        OR (u.role = 'manager' AND EXISTS (
          SELECT 1 FROM public.store_managers m
          WHERE m."userId" = u.id AND m."storeId" = NEW."storeId" AND m."companyId" = NEW."companyId"
        ))
      )
  ) THEN
    RAISE EXCEPTION 'not allowed to manage punch display sessions' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."issuedById" IS DISTINCT FROM app_auth.current_user_id() OR NEW."revokedAt" IS NOT NULL OR NEW."revokedById" IS NOT NULL THEN
      RAISE EXCEPTION 'invalid punch display session' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF OLD."revokedAt" IS NOT NULL
       OR NEW."revokedAt" IS NULL
       OR NEW."revokedById" IS DISTINCT FROM app_auth.current_user_id()
       OR NEW.id IS DISTINCT FROM OLD.id OR NEW."storeId" IS DISTINCT FROM OLD."storeId" OR NEW."issuedById" IS DISTINCT FROM OLD."issuedById"
       OR NEW."tokenHash" IS DISTINCT FROM OLD."tokenHash" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
      RAISE EXCEPTION 'only stopping a punch display session is allowed' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.punch_display_guard() FROM PUBLIC;
CREATE TRIGGER trg_punch_display_guard BEFORE INSERT OR UPDATE ON public.punch_display_sessions
  FOR EACH ROW EXECUTE FUNCTION app_guard.punch_display_guard();

-- 4b. 打刻: アプリは、有効な表示セッション(同じ法人・店舗)を伴わない打刻を作れない(QRを使わない直接打刻の禁止をDBでも強制する)
CREATE FUNCTION app_guard.time_event_punch_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  st record;
BEGIN
  IF current_user <> 'talmo_app' THEN RETURN NEW; END IF;
  IF NEW."deviceSessionId" IS NULL THEN
    RAISE EXCEPTION 'punch requires a QR display session' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO st FROM app_punch.session_state(NEW."deviceSessionId", NEW."occurredAt" AT TIME ZONE 'UTC');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'punch display session is not valid for this store' USING ERRCODE = '42501';
  END IF;
  IF NOT st.valid OR st.company_id <> NEW."companyId" OR st.store_id <> NEW."storeId" THEN
    RAISE EXCEPTION 'punch display session is not valid for this store' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.time_event_punch_guard() FROM PUBLIC;
CREATE TRIGGER trg_time_event_punch_guard BEFORE INSERT ON public.time_events
  FOR EACH ROW EXECUTE FUNCTION app_guard.time_event_punch_guard();

-- 4c. 打刻確認: その店舗の店長だけが pending → confirmed にできる。対象・理由は変えられない
CREATE FUNCTION app_guard.punch_review_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user <> 'talmo_app' THEN RETURN NEW; END IF;
  IF OLD.status <> 'pending' OR NEW.status <> 'confirmed'
     OR NEW."decidedById" IS DISTINCT FROM app_auth.current_user_id()
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW."timeEventId" IS DISTINCT FROM OLD."timeEventId" OR NEW."employeeId" IS DISTINCT FROM OLD."employeeId"
     OR NEW."storeId" IS DISTINCT FROM OLD."storeId" OR NEW."workDate" IS DISTINCT FROM OLD."workDate" OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW."deviationMinutes" IS DISTINCT FROM OLD."deviationMinutes" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'invalid punch review change' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users u
    JOIN public.store_managers m ON m."userId" = u.id AND m."companyId" = u."companyId"
    WHERE u.id = app_auth.current_user_id() AND u."companyId" = OLD."companyId" AND u."isActive" AND u.role = 'manager' AND m."storeId" = OLD."storeId"
  ) THEN
    RAISE EXCEPTION 'only the store manager can confirm a punch review' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.punch_review_guard() FROM PUBLIC;
CREATE TRIGGER trg_punch_review_guard BEFORE UPDATE ON public.punch_reviews
  FOR EACH ROW EXECUTE FUNCTION app_guard.punch_review_guard();

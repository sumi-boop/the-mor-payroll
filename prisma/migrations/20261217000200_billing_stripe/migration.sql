-- TALMO: 契約・課金(Stripe Billing)の保存層
-- 詳細: docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md「契約・課金(Stripe)のDB層」
--
-- 追加のみ(既存の表・データ・権限は変更しない)。Phase B の方針を維持する:
--   - 法人所有の2表(billing_accounts / billing_checkout_sessions)は companyId 必須(空文字不可・作成後に変更不可)、RLS、複合外部キー
--   - アプリ通常ロール(talmo_app)は自法人の行を SELECT できるだけ。INSERT/UPDATE/DELETE の権限は付けない。
--     書込は SECURITY DEFINER の少数の関数(schema app_billing)だけ。表への直接書込は(RLSの前に)権限で拒否される。
--   - 処理済みWebhookイベントの台帳 app_billing.webhook_events は法人を持たない(法人が確定する前に重複判定するため)。
--     アプリ・バッチのどちらにも表の権限を与えず、関数の中でだけ触る。カード情報・Webhook本文・秘密値は保存しない。
--   - Webhookの順不同・再送は DB が吸収する: イベントIDの一意制約(冪等)と、反映済みイベントの発生時刻より古いイベントを捨てる単調性。
-- 前提: 20261216000200 の app_auth / app_guard と、ロール talmo_app / talmo_batch。

-- ---------------------------------------------------------------------
-- 1. 表(Prisma の BillingAccount / BillingCheckoutSession と一致させる)
-- ---------------------------------------------------------------------

-- CreateTable
CREATE TABLE "billing_accounts" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "plan" TEXT,
    "status" TEXT NOT NULL DEFAULT 'none',
    "stripeCustomerId" TEXT,
    "stripeSubscriptionId" TEXT,
    "stripePriceId" TEXT,
    "currentPeriodEnd" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "graceUntil" TIMESTAMP(3),
    "lastEventAt" TIMESTAMP(3),
    "lastEventId" TEXT,
    "riskFlag" TEXT,
    "riskAt" TIMESTAMP(3),
    "errorClass" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_accounts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_accounts_plan_check" CHECK ("plan" IS NULL OR "plan" IN ('STANDARD', 'PRO')),
    CONSTRAINT "billing_accounts_status_check" CHECK ("status" IN ('none', 'incomplete', 'trialing', 'active', 'past_due', 'unpaid', 'paused', 'canceled', 'incomplete_expired')),
    CONSTRAINT "billing_accounts_risk_check" CHECK ("riskFlag" IS NULL OR "riskFlag" IN ('refund', 'dispute', 'fraud_warning')),
    CONSTRAINT "billing_accounts_customer_format_check" CHECK ("stripeCustomerId" IS NULL OR "stripeCustomerId" ~ '^cus_[A-Za-z0-9_]{1,200}$'),
    CONSTRAINT "billing_accounts_subscription_format_check" CHECK ("stripeSubscriptionId" IS NULL OR "stripeSubscriptionId" ~ '^sub_[A-Za-z0-9_]{1,200}$'),
    CONSTRAINT "billing_accounts_price_format_check" CHECK ("stripePriceId" IS NULL OR "stripePriceId" ~ '^price_[A-Za-z0-9_]{1,200}$'),
    -- 契約が生きている状態(利用権限の元になる状態)は、必ずStripeの顧客と契約に結び付いている
    CONSTRAINT "billing_accounts_live_linked_check" CHECK (
      "status" NOT IN ('trialing', 'active', 'past_due', 'unpaid', 'paused')
      OR ("stripeCustomerId" IS NOT NULL AND "stripeSubscriptionId" IS NOT NULL)
    ),
    -- 猶予期限は支払失敗(past_due)のときだけ持つ
    CONSTRAINT "billing_accounts_grace_check" CHECK ("graceUntil" IS NULL OR "status" = 'past_due')
);

-- CreateTable
CREATE TABLE "billing_checkout_sessions" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "plan" TEXT NOT NULL,
    "stripeSessionId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'creating',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_checkout_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_checkout_sessions_plan_check" CHECK ("plan" IN ('STANDARD', 'PRO')),
    CONSTRAINT "billing_checkout_sessions_status_check" CHECK ("status" IN ('creating', 'open', 'completed', 'failed')),
    CONSTRAINT "billing_checkout_sessions_session_format_check" CHECK ("stripeSessionId" IS NULL OR "stripeSessionId" ~ '^cs_[A-Za-z0-9_]{1,200}$'),
    -- Stripe に渡していない(creating / failed 以外)なら、必ず Session ID を持つ
    CONSTRAINT "billing_checkout_sessions_open_has_session_check" CHECK ("status" NOT IN ('open', 'completed') OR "stripeSessionId" IS NOT NULL)
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_accounts_companyId_key" ON "billing_accounts"("companyId");
CREATE UNIQUE INDEX "billing_accounts_stripeCustomerId_key" ON "billing_accounts"("stripeCustomerId");
CREATE UNIQUE INDEX "billing_accounts_stripeSubscriptionId_key" ON "billing_accounts"("stripeSubscriptionId");
CREATE UNIQUE INDEX "billing_checkout_sessions_stripeSessionId_key" ON "billing_checkout_sessions"("stripeSessionId");
CREATE INDEX "billing_checkout_sessions_companyId_createdAt_idx" ON "billing_checkout_sessions"("companyId", "createdAt");

-- AddForeignKey
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "billing_checkout_sessions" ADD CONSTRAINT "billing_checkout_sessions_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- 開始した給与担当は同じ法人の利用者に限る(別法人の利用者は指せない)
ALTER TABLE "billing_checkout_sessions" ADD CONSTRAINT "billing_checkout_sessions_userId_companyId_fkey" FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------
-- 2. 法人整合(0200 と同じ方針)
-- ---------------------------------------------------------------------
ALTER TABLE public.billing_accounts ADD CONSTRAINT billing_accounts_company_nonempty CHECK (length("companyId") > 0);
ALTER TABLE public.billing_checkout_sessions ADD CONSTRAINT billing_checkout_sessions_company_nonempty CHECK (length("companyId") > 0);
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.billing_accounts
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();
CREATE TRIGGER trg_company_immutable BEFORE UPDATE OF "companyId" ON public.billing_checkout_sessions
  FOR EACH ROW EXECUTE FUNCTION app_guard.forbid_company_change();

-- 契約状態の不変条件(管理ロールやバッチが書いても守られる = 関数の実装に依らない最後の防壁)
--   - Stripeの顧客IDは一度結び付いたら変えられない(別の顧客へ付け替えると、他社のStripe顧客の権限を乗っ取れてしまう)
--   - 反映済みイベントの発生時刻(lastEventAt)は戻らない(古いイベントで状態を巻き戻せない)
CREATE FUNCTION app_guard.billing_account_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."stripeCustomerId" IS NOT NULL AND NEW."stripeCustomerId" IS DISTINCT FROM OLD."stripeCustomerId" THEN
    RAISE EXCEPTION 'stripeCustomerId is immutable once linked' USING ERRCODE = '23514';
  END IF;
  IF OLD."lastEventAt" IS NOT NULL AND (NEW."lastEventAt" IS NULL OR NEW."lastEventAt" < OLD."lastEventAt") THEN
    RAISE EXCEPTION 'lastEventAt must not move backwards' USING ERRCODE = '23514';
  END IF;
  IF NEW."createdAt" IS DISTINCT FROM OLD."createdAt" OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'id and createdAt are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.billing_account_guard() FROM PUBLIC;
CREATE TRIGGER trg_billing_account_guard BEFORE UPDATE ON public.billing_accounts
  FOR EACH ROW EXECUTE FUNCTION app_guard.billing_account_guard();

-- Checkout の記録: 開始者・プラン・Session ID は後から変えられない。状態は前にしか進まない。
--   creating -> open | failed / open -> completed | failed / completed, failed は終端
CREATE FUNCTION app_guard.billing_checkout_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW.plan IS DISTINCT FROM OLD.plan OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'checkout session identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD."stripeSessionId" IS NOT NULL AND NEW."stripeSessionId" IS DISTINCT FROM OLD."stripeSessionId" THEN
    RAISE EXCEPTION 'stripeSessionId is immutable once set' USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'creating' AND NEW.status IN ('open', 'completed', 'failed'))
    OR (OLD.status = 'open' AND NEW.status IN ('completed', 'failed'))
  ) THEN
    RAISE EXCEPTION 'invalid checkout status transition % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app_guard.billing_checkout_guard() FROM PUBLIC;
CREATE TRIGGER trg_billing_checkout_guard BEFORE UPDATE ON public.billing_checkout_sessions
  FOR EACH ROW EXECUTE FUNCTION app_guard.billing_checkout_guard();

-- ---------------------------------------------------------------------
-- 3. RLS と権限
--    app: 自法人の行の SELECT だけ(書込の権限もポリシーも無い)。batch: 法人単位の移行・削除用に、検証済みの system コンテキスト内でのみ他の表と同じ。
-- ---------------------------------------------------------------------
ALTER TABLE public.billing_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.billing_accounts FOR SELECT TO talmo_app USING ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation ON public.billing_checkout_sessions FOR SELECT TO talmo_app USING ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation_batch ON public.billing_accounts FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());
CREATE POLICY tenant_isolation_batch ON public.billing_checkout_sessions FOR ALL TO talmo_batch
  USING ("companyId" = app_auth.current_company_id()) WITH CHECK ("companyId" = app_auth.current_company_id());

REVOKE ALL ON public.billing_accounts, public.billing_checkout_sessions FROM PUBLIC;
GRANT SELECT ON public.billing_accounts, public.billing_checkout_sessions TO talmo_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.billing_accounts, public.billing_checkout_sessions TO talmo_batch;

-- ---------------------------------------------------------------------
-- 4. 処理済みWebhookイベントの台帳(法人を持たない)と、Stripe用の関数の置き場
-- ---------------------------------------------------------------------
CREATE SCHEMA app_billing;
REVOKE ALL ON SCHEMA app_billing FROM PUBLIC;
GRANT USAGE ON SCHEMA app_billing TO talmo_app; -- talmo_batch には付けない(バッチはWebhookを処理しない)

-- 1イベント1行。Stripeのイベント本文・顧客情報は保存しない(IDと種別と結果だけ)。
-- 同じイベントIDの再送は PRIMARY KEY で弾く。反映と同じトランザクションで記録するため、反映に失敗(ロールバック)したイベントは記録されず、Stripeの再送で再処理される。
CREATE TABLE app_billing.webhook_events (
  event_id       text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]{1,200}$'),
  event_type     text NOT NULL CHECK (event_type IN (
    'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed',
    'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
    'invoice.paid', 'invoice.payment_failed',
    'charge.dispute.created', 'charge.refunded', 'radar.early_fraud_warning.created'
  )),
  stripe_created timestamptz NOT NULL, -- イベントの発生時刻(Stripe側)
  outcome        text NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored', 'conflict')),
  received_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_events_received_at_idx ON app_billing.webhook_events (received_at); -- 将来の保持期間つき削除用
REVOKE ALL ON app_billing.webhook_events FROM PUBLIC;
ALTER TABLE app_billing.webhook_events ENABLE ROW LEVEL SECURITY; -- ポリシー無し = オーナー(関数)以外は何も見えない・書けない

-- ---------------------------------------------------------------------
-- 5. チェックアウト開始(法人コンテキストの中で、自法人にだけ書く)
--    app_auth.enter_tenant が検証した「法人 + 利用者」を使う。引数の法人IDは受け取らない。
-- ---------------------------------------------------------------------

-- 給与担当だけが開始できる。既に有効な契約(Stripe側で継続中)がある法人は新規契約を作れない(変更・解約はCustomer Portalで行う)。
-- 戻り値: Stripe の client_reference_id に渡す記録ID
CREATE FUNCTION app_billing.begin_checkout(p_plan text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_company text := app_auth.current_company_id();
  v_user text := nullif(current_setting('app.user_id', true), '');
  v_status text;
  v_id text;
BEGIN
  IF v_company IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'tenant context with a user is required' USING ERRCODE = '42501';
  END IF;
  IF p_plan IS NULL OR p_plan NOT IN ('STANDARD', 'PRO') THEN
    RAISE EXCEPTION 'invalid plan' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_user AND "companyId" = v_company AND "isActive" AND role = 'payroll') THEN
    RAISE EXCEPTION 'payroll role is required' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.billing_accounts (id, "companyId", "updatedAt")
  VALUES ('ba_' || replace(gen_random_uuid()::text, '-', ''), v_company, (now() AT TIME ZONE 'UTC'))
  ON CONFLICT ("companyId") DO NOTHING;
  SELECT status INTO v_status FROM public.billing_accounts WHERE "companyId" = v_company FOR UPDATE;
  IF v_status IN ('trialing', 'active', 'past_due', 'unpaid', 'paused') THEN
    RAISE EXCEPTION 'subscription already exists' USING ERRCODE = '55000';
  END IF;

  v_id := 'bcs_' || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO public.billing_checkout_sessions (id, "companyId", "userId", plan, status, "updatedAt")
  VALUES (v_id, v_company, v_user, p_plan, 'creating', (now() AT TIME ZONE 'UTC'));
  RETURN v_id;
END
$$;

-- Stripe が Checkout Session を作れたら、その ID を記録して open にする(同じ値の再実行は何もしない)
CREATE FUNCTION app_billing.attach_checkout(p_id text, p_stripe_session_id text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_company text := app_auth.current_company_id();
  v_n int;
  v_existing text;
BEGIN
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'tenant context is required' USING ERRCODE = '42501';
  END IF;
  IF p_stripe_session_id IS NULL OR p_stripe_session_id !~ '^cs_[A-Za-z0-9_]{1,200}$' THEN
    RAISE EXCEPTION 'invalid stripe session id' USING ERRCODE = '22023';
  END IF;
  UPDATE public.billing_checkout_sessions
     SET "stripeSessionId" = p_stripe_session_id, status = 'open', "updatedAt" = (now() AT TIME ZONE 'UTC')
   WHERE id = p_id AND "companyId" = v_company AND status = 'creating' AND "stripeSessionId" IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    -- Webhook が先に記録していた・再実行の場合は、同じ Session ID である限り成功とする。それ以外は拒否(存在しない/他法人も同じ扱い)
    SELECT "stripeSessionId" INTO v_existing FROM public.billing_checkout_sessions WHERE id = p_id AND "companyId" = v_company;
    IF v_existing IS DISTINCT FROM p_stripe_session_id THEN
      RAISE EXCEPTION 'checkout session cannot be attached' USING ERRCODE = '55000';
    END IF;
  END IF;
END
$$;

-- Stripe の Session 作成に失敗したとき。まだ Stripe に渡っていない(creating)記録だけを failed にする。再実行しても何も起きない。
CREATE FUNCTION app_billing.fail_checkout(p_id text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_company text := app_auth.current_company_id();
BEGIN
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'tenant context is required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.billing_checkout_sessions SET status = 'failed', "updatedAt" = (now() AT TIME ZONE 'UTC')
   WHERE id = p_id AND "companyId" = v_company AND status = 'creating';
END
$$;

-- 利用権限: 自法人(法人コンテキストの中)の契約が active / trialing、または支払失敗の猶予期間内で、プランが判明している。
-- 時刻列は Prisma と同じ UTC 固定の TIMESTAMP(3)(タイムゾーンなし)。DBのタイムゾーン設定に依らないよう UTC で比べる。
-- SECURITY INVOKER: 呼び出し側のRLSのまま自法人の行だけを見る。法人コンテキストが無ければ常に false。
CREATE FUNCTION app_billing.is_entitled() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog
AS $$
  SELECT COALESCE((
    SELECT a.plan IS NOT NULL
       AND (a.status IN ('active', 'trialing') OR (a.status = 'past_due' AND a."graceUntil" IS NOT NULL AND a."graceUntil" > (now() AT TIME ZONE 'UTC')))
      FROM public.billing_accounts a
     WHERE a."companyId" = app_auth.current_company_id()
  ), false)
$$;

-- ---------------------------------------------------------------------
-- 6. 署名検証済みWebhookの反映(法人コンテキストの外で、Stripe のID から法人を引く)
--    呼び出し側(サーバー)が Stripe の署名を検証し、本文を解釈して正規化した値だけを渡す。DBは署名を検証できないため、
--    ここは「署名検証済みのサーバー処理だけが呼ぶ」ことに依存する(通常の画面・API・利用者入力から呼ばない。試験で呼び出し元を固定する)。
--    DBが守ること: 冪等(同じイベントIDは二度反映しない)・順不同(古いイベントで巻き戻さない)・法人の取り違え防止・
--                   他の法人のStripe ID(顧客/契約)の乗っ取り防止・利用権限は契約状態からだけ決まる。
--    法人コンテキストの中からは呼べない(通常リクエストの処理と取り違えない)。
--
--    戻り値: applied(反映) / stale(古いので捨てた) / ignored(対象外・別の契約) / conflict(他の法人のIDと衝突・矛盾。反映せず)
--            duplicate(処理済み。何もしない) / unlinked(まだ法人に結び付かない。記録しない=呼び出し側は5xxを返して再送させる)
-- ---------------------------------------------------------------------
CREATE FUNCTION app_billing.apply_event(
  p_event_id text,
  p_event_type text,
  p_event_created timestamptz,
  p_customer_id text DEFAULT NULL,
  p_subscription_id text DEFAULT NULL,
  p_checkout_session_id text DEFAULT NULL,
  p_client_reference_id text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_plan text DEFAULT NULL,
  p_price_id text DEFAULT NULL,
  p_current_period_end timestamptz DEFAULT NULL,
  p_cancel_at_period_end boolean DEFAULT NULL,
  p_grace_days integer DEFAULT 7
) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  a public.billing_accounts%ROWTYPE;
  cs public.billing_checkout_sessions%ROWTYPE;
  v_inserted int;
  v_outcome text;
  v_terminal boolean;
  v_live constant text[] := ARRAY['trialing', 'active', 'past_due', 'unpaid', 'paused'];
  v_new_status text;
  v_grace timestamp;
  v_risk text;
  v_rank_new int;
  v_rank_old int;
  -- 時刻列は UTC 固定の TIMESTAMP(3)。DBセッションのタイムゾーンに依らないよう UTC の値へそろえてから比べる・書く
  v_created timestamp;
  v_period_end timestamp;
  v_now timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  IF app_auth.current_company_id() IS NOT NULL THEN
    RAISE EXCEPTION 'webhook state must not be applied inside a tenant context' USING ERRCODE = '42501';
  END IF;

  -- 入力の形(署名検証後でも、DBに入る前に境界を確認する)
  IF p_event_id IS NULL OR p_event_id !~ '^evt_[A-Za-z0-9_]{1,200}$' THEN
    RAISE EXCEPTION 'invalid event id' USING ERRCODE = '22023';
  END IF;
  IF p_event_type IS NULL OR p_event_type NOT IN (
    'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed',
    'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
    'invoice.paid', 'invoice.payment_failed',
    'charge.dispute.created', 'charge.refunded', 'radar.early_fraud_warning.created'
  ) THEN
    RAISE EXCEPTION 'unsupported event type' USING ERRCODE = '22023';
  END IF;
  -- 発生時刻は反映の順序の基準。極端な未来の値で以後のイベントを止められないよう、時計のずれ程度までに限る
  IF p_event_created IS NULL OR p_event_created < timestamptz '2010-01-01' OR p_event_created > now() + interval '1 hour' THEN
    RAISE EXCEPTION 'invalid event time' USING ERRCODE = '22023';
  END IF;
  IF (p_customer_id IS NOT NULL AND p_customer_id !~ '^cus_[A-Za-z0-9_]{1,200}$')
     OR (p_subscription_id IS NOT NULL AND p_subscription_id !~ '^sub_[A-Za-z0-9_]{1,200}$')
     OR (p_checkout_session_id IS NOT NULL AND p_checkout_session_id !~ '^cs_[A-Za-z0-9_]{1,200}$')
     OR (p_price_id IS NOT NULL AND p_price_id !~ '^price_[A-Za-z0-9_]{1,200}$')
     OR (p_client_reference_id IS NOT NULL AND p_client_reference_id !~ '^[A-Za-z0-9_]{1,100}$')
     OR (p_plan IS NOT NULL AND p_plan NOT IN ('STANDARD', 'PRO'))
     OR (p_status IS NOT NULL AND p_status NOT IN ('incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused')) THEN
    RAISE EXCEPTION 'invalid event field' USING ERRCODE = '22023';
  END IF;
  IF p_event_type IN ('customer.subscription.created', 'customer.subscription.updated') AND p_status IS NULL THEN
    RAISE EXCEPTION 'status is required for subscription events' USING ERRCODE = '22023';
  END IF;
  IF p_grace_days IS NULL OR p_grace_days < 0 OR p_grace_days > 30 THEN
    RAISE EXCEPTION 'invalid grace period' USING ERRCODE = '22023';
  END IF;
  v_created := p_event_created AT TIME ZONE 'UTC';
  v_period_end := p_current_period_end AT TIME ZONE 'UTC';

  -- 冪等: 同じイベントIDは1回だけ反映する。同時に届いた同一イベントは、先の1件が確定するまでここで待ち、後の1件は duplicate になる
  INSERT INTO app_billing.webhook_events (event_id, event_type, stripe_created, outcome)
  VALUES (p_event_id, p_event_type, p_event_created, 'applied')
  ON CONFLICT (event_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    RETURN 'duplicate';
  END IF;

  -- ---------------- Checkout の結び付け ----------------
  IF p_event_type LIKE 'checkout.session.%' THEN
    IF p_client_reference_id IS NULL AND p_checkout_session_id IS NULL THEN
      v_outcome := 'ignored';
    ELSE
      -- 法人の確定は DB に保存した対応だけが根拠(Stripeのmetadataや本文の法人IDは使わない)。
      -- 先に client_reference_id(= 記録ID)で引く。Session ID の記録(attach)より先にWebhookが届いても結び付けられる。
      IF p_client_reference_id IS NOT NULL THEN
        SELECT * INTO cs FROM public.billing_checkout_sessions WHERE id = p_client_reference_id FOR UPDATE;
      ELSE
        SELECT * INTO cs FROM public.billing_checkout_sessions WHERE "stripeSessionId" = p_checkout_session_id FOR UPDATE;
      END IF;
      IF NOT FOUND THEN
        DELETE FROM app_billing.webhook_events WHERE event_id = p_event_id; -- 記録しない。呼び出し側が再送させる
        RETURN 'unlinked';
      END IF;
      IF p_checkout_session_id IS NOT NULL AND cs."stripeSessionId" IS NOT NULL AND cs."stripeSessionId" <> p_checkout_session_id THEN
        v_outcome := 'conflict'; -- 記録された Session と別の Session が同じ記録IDを名乗っている
      ELSIF p_checkout_session_id IS NOT NULL AND cs."stripeSessionId" IS NULL
            AND EXISTS (SELECT 1 FROM public.billing_checkout_sessions WHERE "stripeSessionId" = p_checkout_session_id) THEN
        v_outcome := 'conflict';
      ELSE
        -- 結び付け先の契約情報を確保(無ければ作る)してロック
        INSERT INTO public.billing_accounts (id, "companyId", "updatedAt")
        VALUES ('ba_' || replace(gen_random_uuid()::text, '-', ''), cs."companyId", v_now)
        ON CONFLICT ("companyId") DO NOTHING;
        SELECT * INTO a FROM public.billing_accounts WHERE "companyId" = cs."companyId" FOR UPDATE;

        IF p_event_type = 'checkout.session.async_payment_failed' THEN
          -- 非同期決済の失敗: 権限は付けない。記録の状態を failed にし、契約情報には分類だけ残す(状態・時刻の基準は動かさない)
          UPDATE public.billing_checkout_sessions SET status = 'failed', "updatedAt" = v_now
           WHERE id = cs.id AND status IN ('creating', 'open');
          UPDATE public.billing_accounts SET "errorClass" = 'async_payment_failed', "updatedAt" = v_now WHERE id = a.id;
          v_outcome := 'applied';
        ELSIF p_customer_id IS NULL OR p_subscription_id IS NULL THEN
          v_outcome := 'ignored'; -- 契約モードのCheckoutは顧客と契約を必ず持つ。欠けていれば何も結び付けない(既存の結び付きを消さない)
        ELSIF a."stripeCustomerId" IS NOT NULL AND a."stripeCustomerId" <> p_customer_id THEN
          UPDATE public.billing_accounts SET "errorClass" = 'customer_mismatch', "updatedAt" = v_now WHERE id = a.id;
          v_outcome := 'conflict';
        ELSIF EXISTS (SELECT 1 FROM public.billing_accounts WHERE "stripeCustomerId" = p_customer_id AND id <> a.id)
              OR EXISTS (SELECT 1 FROM public.billing_accounts WHERE "stripeSubscriptionId" = p_subscription_id AND id <> a.id) THEN
          -- 他の法人に結び付いている Stripe の顧客・契約は奪えない
          UPDATE public.billing_accounts SET "errorClass" = 'stripe_id_conflict', "updatedAt" = v_now WHERE id = a.id;
          v_outcome := 'conflict';
        ELSIF a."stripeSubscriptionId" IS DISTINCT FROM p_subscription_id
              AND a."stripeSubscriptionId" IS NOT NULL AND a.status = ANY (v_live) THEN
          -- 有効な契約が既にある法人に、別の契約は結び付けない
          UPDATE public.billing_accounts SET "errorClass" = 'subscription_conflict', "updatedAt" = v_now WHERE id = a.id;
          v_outcome := 'conflict';
        ELSE
          IF a."stripeSubscriptionId" IS NOT DISTINCT FROM p_subscription_id AND a."stripeSubscriptionId" IS NOT NULL THEN
            -- 既に結び付いている(再結び付け・非同期決済の成功): 状態は変えない
            UPDATE public.billing_accounts SET "stripeCustomerId" = coalesce("stripeCustomerId", p_customer_id), "updatedAt" = v_now WHERE id = a.id;
          ELSE
            -- 新しい契約へ結び付ける。権限はまだ付けない(incomplete)。有効化は invoice.paid / 契約状態のWebhookだけが行う。
            -- プランは、開始時にサーバーが記録した値(利用者の入力ではない)。
            UPDATE public.billing_accounts
               SET "stripeCustomerId" = p_customer_id,
                   "stripeSubscriptionId" = p_subscription_id,
                   status = 'incomplete',
                   plan = cs.plan, "stripePriceId" = NULL, "currentPeriodEnd" = NULL, "cancelAtPeriodEnd" = false,
                   "graceUntil" = NULL, "errorClass" = NULL, "updatedAt" = v_now
             WHERE id = a.id;
          END IF;
          IF cs."stripeSessionId" IS NULL AND p_checkout_session_id IS NOT NULL THEN
            UPDATE public.billing_checkout_sessions SET "stripeSessionId" = p_checkout_session_id, "updatedAt" = v_now WHERE id = cs.id;
          END IF;
          UPDATE public.billing_checkout_sessions SET status = 'completed', "updatedAt" = v_now
           WHERE id = cs.id AND (status IN ('open') OR (status = 'creating' AND "stripeSessionId" IS NOT NULL));
          v_outcome := 'applied';
        END IF;
      END IF;
    END IF;

  -- ---------------- 契約・請求・リスク: Stripe の顧客/契約ID から法人を引く ----------------
  ELSE
    IF p_subscription_id IS NOT NULL THEN
      SELECT * INTO a FROM public.billing_accounts WHERE "stripeSubscriptionId" = p_subscription_id FOR UPDATE;
    END IF;
    IF a.id IS NULL AND p_customer_id IS NOT NULL THEN
      SELECT * INTO a FROM public.billing_accounts WHERE "stripeCustomerId" = p_customer_id FOR UPDATE;
    END IF;
    IF a.id IS NULL THEN
      DELETE FROM app_billing.webhook_events WHERE event_id = p_event_id; -- 結び付く前に届いた(順不同)。記録せず再送させる
      RETURN 'unlinked';
    END IF;

    IF p_customer_id IS NOT NULL AND a."stripeCustomerId" IS DISTINCT FROM p_customer_id THEN
      v_outcome := 'conflict'; -- 契約IDは一致するが顧客が違う: 反映しない
    ELSIF p_subscription_id IS NOT NULL AND a."stripeSubscriptionId" IS DISTINCT FROM p_subscription_id THEN
      v_outcome := 'ignored'; -- 以前の(置き換え済みの)契約のイベント
    ELSIF p_event_type IN ('charge.dispute.created', 'charge.refunded', 'radar.early_fraud_warning.created') THEN
      -- リスク: 状態・時刻の基準は動かさない。自動停止はしない(要確認の旗だけ)。より重いものを軽いもので上書きしない。
      v_risk := CASE p_event_type WHEN 'charge.refunded' THEN 'refund' WHEN 'charge.dispute.created' THEN 'dispute' ELSE 'fraud_warning' END;
      v_rank_new := CASE v_risk WHEN 'refund' THEN 1 WHEN 'dispute' THEN 2 ELSE 3 END;
      v_rank_old := CASE a."riskFlag" WHEN 'refund' THEN 1 WHEN 'dispute' THEN 2 WHEN 'fraud_warning' THEN 3 ELSE 0 END;
      IF v_rank_new >= v_rank_old THEN
        UPDATE public.billing_accounts SET "riskFlag" = v_risk, "riskAt" = v_created, "updatedAt" = v_now WHERE id = a.id;
      END IF;
      v_outcome := 'applied';
    ELSE
      -- 状態を変えるイベント(契約の作成/更新/削除・請求の成否)。順不同対策: 反映済みの最新より古いものは捨てる。
      v_terminal := a.status IN ('canceled', 'incomplete_expired');
      v_new_status := CASE p_event_type
        WHEN 'customer.subscription.deleted' THEN 'canceled'
        WHEN 'invoice.paid' THEN 'active'
        WHEN 'invoice.payment_failed' THEN 'past_due'
        ELSE p_status
      END;
      IF a."lastEventAt" IS NOT NULL AND v_created < a."lastEventAt" THEN
        v_outcome := 'stale';
      ELSIF a."lastEventAt" IS NOT NULL AND v_created = a."lastEventAt" AND v_terminal AND v_new_status NOT IN ('canceled', 'incomplete_expired') THEN
        v_outcome := 'stale'; -- 同時刻なら、終端(解約)を非終端の状態で蘇らせない
      ELSIF p_event_type IN ('invoice.paid', 'invoice.payment_failed') AND (v_terminal OR a.status = 'none') THEN
        v_outcome := 'ignored'; -- 解約済み・未契約の契約に対する請求イベントでは復活させない(再契約は新しい契約への結び付けだけ)
      ELSIF p_event_type = 'invoice.payment_failed' AND a.status = 'incomplete' THEN
        -- 初回の決済失敗: 権限は付けない(incompleteのまま)。分類だけ残す
        UPDATE public.billing_accounts
           SET "errorClass" = 'payment_failed', "lastEventAt" = v_created, "lastEventId" = p_event_id, "updatedAt" = v_now
         WHERE id = a.id;
        v_outcome := 'applied';
      ELSE
        -- 支払失敗の猶予: 既に past_due なら最初の失敗時点を保つ(失敗の再通知で延長しない)
        IF v_new_status = 'past_due' THEN
          v_grace := CASE WHEN a.status = 'past_due' AND a."graceUntil" IS NOT NULL THEN a."graceUntil" ELSE v_created + make_interval(days => p_grace_days) END;
        END IF;
        UPDATE public.billing_accounts
           SET status = v_new_status,
               plan = CASE WHEN p_event_type IN ('customer.subscription.created', 'customer.subscription.updated') THEN p_plan ELSE plan END,
               "stripePriceId" = CASE WHEN p_event_type IN ('customer.subscription.created', 'customer.subscription.updated') THEN p_price_id ELSE "stripePriceId" END,
               "currentPeriodEnd" = coalesce(v_period_end, "currentPeriodEnd"),
               "cancelAtPeriodEnd" = coalesce(p_cancel_at_period_end, "cancelAtPeriodEnd"),
               "graceUntil" = v_grace,
               "stripeSubscriptionId" = coalesce("stripeSubscriptionId", p_subscription_id),
               "errorClass" = CASE
                 WHEN p_event_type IN ('customer.subscription.created', 'customer.subscription.updated') AND p_price_id IS NOT NULL AND p_plan IS NULL THEN 'unknown_price'
                 WHEN p_event_type = 'invoice.payment_failed' THEN 'payment_failed'
                 WHEN p_event_type IN ('invoice.paid', 'customer.subscription.created', 'customer.subscription.updated') THEN NULL
                 ELSE "errorClass" END,
               "lastEventAt" = v_created, "lastEventId" = p_event_id, "updatedAt" = v_now
         WHERE id = a.id;
        v_outcome := 'applied';
      END IF;
    END IF;
  END IF;

  UPDATE app_billing.webhook_events SET outcome = v_outcome WHERE event_id = p_event_id;
  RETURN v_outcome;
END
$$;

-- ---------------------------------------------------------------------
-- 7. 関数の権限(PUBLICには付けない。talmo_app のみ。バッチには付けない)
-- ---------------------------------------------------------------------
REVOKE ALL ON FUNCTION app_billing.begin_checkout(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_billing.attach_checkout(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_billing.fail_checkout(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_billing.is_entitled() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_billing.apply_event(text, text, timestamptz, text, text, text, text, text, text, text, timestamptz, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_billing.begin_checkout(text) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_billing.attach_checkout(text, text) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_billing.fail_checkout(text) TO talmo_app;
GRANT EXECUTE ON FUNCTION app_billing.is_entitled() TO talmo_app;
GRANT EXECUTE ON FUNCTION app_billing.apply_event(text, text, timestamptz, text, text, text, text, text, text, text, timestamptz, boolean, integer) TO talmo_app;

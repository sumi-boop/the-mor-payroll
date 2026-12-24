# TALMO Stripe(HTTP層)・公開準備 運用メモ

DB層は `docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md`「契約・課金(Stripe)のDB層」。ここはHTTP層と公開手順。**この文書の手順は、承認後に運用者が実施する。コードは Stripe / Render の設定を変更しない。**

## 構成
| 経路 | 役割 |
|---|---|
| `POST /api/billing/checkout` | 給与担当だけ。bodyは `{plan}` のみ(余計なキーは400)。法人はログイン本人から決定。DB記録(begin) → Stripe → Session ID記録(attach)。 |
| `POST /api/billing/portal` | 給与担当だけ。顧客IDは自法人のDB記録から。法務未承認でも開ける(既存契約者を止めない)。 |
| `GET /api/billing/status` | 自法人の契約状態(Stripe IDは返さない)。 |
| `POST /api/stripe/webhook` | Stripe署名(raw body)で認証。正規化した値だけを `app_billing.apply_event` へ。 |
| `GET /api/health` | DB接続・migration準備状態のみ。失敗時503。 |
| `/pricing` `/billing/success` `/billing/cancel` `/legal/terms` `/legal/privacy` | 未ログインで閲覧可。成功画面は権限を付与しない。 |

## fail closed の条件
- Checkout: キー・Price ID(2つ・別ID)・公開URL(https origin)・`TALMO_LEGAL_APPROVED=true` のどれかが欠ける/不正 → 503(Stripe・DBに触れない)。
- Webhook: `STRIPE_WEBHOOK_SECRET` 未設定 → 503。署名不正 → 400。契約に未結合のイベント(`unlinked`)→ 503(Stripeが再送)。
- `TALMO_ENFORCE_SUBSCRIPTION`: `"false"` だけが無効。`true`・未設定・異常値は、契約が有効でない法人の業務API(`/api/talmo/*`。`GET me` を除く)を403にする。`TALMO_COMPLIMENTARY_COMPANY_ID` に指定した1法人は除く(下の「1法人の無償利用」)。`render.yaml` は `sync:false`(値はダッシュボードで管理)。
- 状態の同期は Webhook だけ。metadata は権限の根拠にしない(Checkout記録ID `client_reference_id` と Stripe の顧客/契約IDだけ)。

## SandboxでのWebhook受入手順(承認後)
1. Stripe Sandbox で制限付きキー(Checkout Session作成・Billing Portal作成・Charge参照)と、月額Price 2つ(STANDARD / PRO。税込、Stripe Taxは使わない)を作る。
2. Sandbox の Webhook エンドポイントを `https://<公開URL>/api/stripe/webhook` に作成し、11イベントを選ぶ(`checkout.session.completed` / `.async_payment_succeeded` / `.async_payment_failed` / `customer.subscription.created|updated|deleted` / `invoice.paid` / `invoice.payment_failed` / `charge.dispute.created` / `charge.refunded` / `radar.early_fraud_warning.created`)。
3. Stripe Dashboard の Checkout 設定で、利用規約のURLを設定する(同意必須のため)。公開前に法務承認(05)を得て `TALMO_LEGAL_APPROVED=true`。
4. 環境変数(下)を Render に設定。給与担当でログイン → `/pricing` から申込 → テストカード → `/billing/success` 後、`/api/billing/status` が `incomplete → active` になることを確認(成功画面だけでは変わらない)。
5. Dashboard から同一イベントを再送 → 状態が変わらない(`duplicate`)。Portal で解約予約 → `cancelAtPeriodEnd`。支払失敗カードで `past_due`(猶予7日)。契約削除で `canceled`。
6. 確認後に `TALMO_ENFORCE_SUBSCRIPTION=true` へ(未契約法人の業務APIが403になる)。

## 環境変数(値はRenderで設定。Gitに置かない)
`STRIPE_RESTRICTED_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_STANDARD_PRICE_ID` / `STRIPE_PRO_PRICE_ID` / `TALMO_PUBLIC_BASE_URL` / `TALMO_LEGAL_APPROVED` / `TALMO_ENFORCE_SUBSCRIPTION`(未設定は制限する) / `TALMO_COMPLIMENTARY_COMPANY_ID`(任意)。既存のDB切替用の変数は `docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md`。

## 1法人の無償利用(受付停止のまま利用を続ける)
`TALMO_COMPLIMENTARY_COMPANY_ID` に法人の恒久ID(本番DBの法人の `id`。名称ではない)を1つ設定すると、その法人は契約なしで業務APIを使える。Checkoutは受付中でも409。契約の記録・Webhook・Portalは変わらず、Stripeの既存契約があっても解約されない(請求を止めるにはPortalで解約する)。役割・担当店舗の制限は変わらない。

切替順(承認後): ① 対象のIDを確認して `TALMO_COMPLIMENTARY_COMPANY_ID` を設定し、この機能を含む版をデプロイ → ② 対象法人の給与担当で `/api/billing/status` が `complimentary: true` であることを確認 → ③ `TALMO_ENFORCE_SUBSCRIPTION=true` → ④ 対象法人の業務画面が使えることを確認。受付停止は `TALMO_LEGAL_APPROVED` を `true` にしないことで保つ。

注意: この機能より前の版へ戻すときは、先に `TALMO_ENFORCE_SUBSCRIPTION=false` にする(旧版はIDを読まないため、対象法人が403になる)。

## Render公開とロールバック
- 公開: `docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md` §7 の手順に従う(migration `20261217000200_billing_stripe` は追加のみ)。`render.yaml` の `healthCheckPath: /api/health` で起動確認。
- ロールバック(アプリ): 直前のデプロイへ戻す。課金のDB表は残して差し支えない(使われないだけ)。受付の即時停止は `TALMO_LEGAL_APPROVED` を外す(Checkoutは503。既存契約者のPortalとWebhookは動く)。業務の制限を外すのは `TALMO_ENFORCE_SUBSCRIPTION=false`。
- ロールバック(DB): `prisma/rollback/20261217000200_billing_stripe.down.sql`(課金の表・関数・スキーマだけを外す。契約記録は失われるため、実施前にバックアップ)。

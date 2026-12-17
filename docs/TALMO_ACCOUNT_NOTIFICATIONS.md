# TALMO 従業員招待・初期登録・パスワード再設定・通知(優先項目2・3)

本番DBへの migration 適用・外部メール/cronの契約は **未実施**。コード・migration・UI・試験・本書までを完成させた状態。

## migration
| 名前 | 内容 |
|---|---|
| `20261217000500_notification_outbox` | `shift_periods.submitDeadline`、`notifications`(in-app)、`notification_deliveries`(outbox)、`notification_preferences`、`user_contacts`、schema `app_notify`(enqueue / claim / finish / scan_shift_deadlines / purge ほか) |
| `20261217000600_account_invitations_password_reset` | `account_invitations`、`password_reset_tokens`、`app_auth` の招待・再設定関数、退職時の利用者無効化トリガー(+既存退職者の無効化) |
| `20261217000850_invitation_employee_number_normalization` | `app_auth.accept_invitation` の差し替えのみ(従業員番号の照合を、保存値・入力の両側で NFKC → 前後の空白除去 → lower に揃える)。データは変更しない。down: 同名 `.down.sql` |

rollback SQL: `prisma/rollback/` の同名 `.down.sql`(0600 → 0500 の順で適用)。いずれも複合FK `(id, companyId)`・RLS・最小権限(`talmo_batch` には権限なし)。

## 招待・初期登録
- 招待は 会社・従業員・ロール(employee / manager)・連絡先メールに拘束。トークンは暗号学的乱数32バイト(base64url 43文字)。DBには SHA-256 hash のみ。
- 有効期間: 招待 48時間 / パスワード再設定 30分。単回使用。再発行すると旧リンクは同時に失効。取消可。1人につき有効な招待・再設定は1件(部分一意)。
- 消費は DB関数内で行ロック(`FOR UPDATE`)→原子的。並行10回の承諾でも成立1回(試験済み)。
- リンクはURLの **fragment**(`/invite#t=…`, `/reset-password#t=…`)。ページが読み取り後に `history.replaceState` で消し、APIへはPOST本文で送る。クエリ・パスに秘密を載せない。`Referrer-Policy: no-referrer`、`no-store`、`noindex`。
- 本人確認: 生年月日(なければ従業員番号。全角/半角・大文字小文字・前後の空白は同一視)。5回失敗で招待が失効(ロック)。登録時にパスワードhash(bcrypt, 既存方式)で `users` を作成し、従業員へ紐付け。
- パスワード方針: 12文字以上・72バイト以下、よく使われる語/連番/繰り返し/ID・氏名を含むものを拒否。文字種は強制しない。
- 再設定成功時: `passwordHash` が変わる → セッションは `credentialVersion`(hashのSHA-256)で全て失効。他の未使用リンクも失効。セキュリティ通知(in-app+メール。opt-out不可)。
- 本人申請は同一応答(存在・連絡先・送信可否に依らない、処理時間も揃える)。ユーザーごと 3件/時間(DB)+IP/ID別のメモリ内制限。
- 退職(`employees.status = resigned`)で利用者は自動で無効化され、再設定リンクも取り消される。無効なアカウントはログイン・再設定とも不可。

## メール(outbox + ドライバ)
- すべて `notification_deliveries` に積み、ワーカー(`dispatchOutbox`)が `FOR UPDATE SKIP LOCKED` で確保して送る。再試行は 1分/5分/30分/2時間、最大5回。
- 秘密リンクは AES-256-GCM の暗号文でのみ保存し、送信・失敗・期限・取消のいずれでも削除(DBのCHECKで保証)。連絡先メールも暗号化(AADに法人・従業員)。
- ドライバ: `TALMO_EMAIL_PROVIDER`(`resend` 実装済み・`capture` は開発/試験のみ・`registerEmailProvider` で追加可)。**未設定時は黙って成功扱いにしない**: 配信は `blocked(provider_unconfigured)` で残り、管理画面に「送信未設定/リンクコピー可」と出る。設定後の次回実行で送信される。
- 本文・ログ・例外にパスワード・口座・金額・トークンを含めない。

## 通知
- 種別: シフト募集開始 / 提出締切前(24時間前)/ 締切 / シフト公開 / 公開後の変更 / 修正申請の承認・却下 / 給与明細公開 / パスワード変更(セキュリティ)。
- 業務サービスの同一トランザクション内で `app_notify.enqueue`。一意キー `(companyId, recipient, dedupeKey)` で二重通知なし。業務が失敗すれば通知も残らない。
- in-app は必須(従業員スマホの「お知らせ」: 未読一覧・既読化、ページング)。管理画面(給与担当): 配信履歴・失敗・保留・再試行・設定状態。
- メールは本人が種別ごとにオプトイン(既定オフ)。セキュリティ通知は常に送る。未確認/未登録の宛先は `blocked(no_email)` として見える。
- 明細公開の通知は対象月だけ(金額・氏名・口座なし)。リンクは認証後の本人の画面(`/talmo/employee?tab=slips`)。
- 保持期間: 通知 180日、完了した配信履歴 180日、秘密リンク送信記録 30日(定時実行で `purge_expired`)。

## 定時実行(外部cron)
`POST /api/internal/scheduler/tick`(HMAC-SHA256。ヘッダー `x-talmo-timestamp` / `x-talmo-signature`。±5分)。
内容: 締切通知のスキャン → メール送信 → 保持期間の削除 → 最終実行の記録。多重実行しても通知は1件。
`TALMO_SCHEDULER_SECRET`(32文字以上)未設定は 503。管理画面は「未設定 / 未実行 / 停止(30分以上)/ 正常」を表示する。
実行例(Render Cron Job などで 5〜15分ごと): `node scripts/talmo-scheduler-tick.mjs`(`TALMO_PUBLIC_BASE_URL` と `TALMO_SCHEDULER_SECRET` が必要)。

## 環境変数(`.env.example` 参照)
`TALMO_EMAIL_PROVIDER` / `TALMO_EMAIL_FROM` / `TALMO_EMAIL_API_KEY` / `TALMO_PII_ENCRYPTION_KEY_V1` / `TALMO_SCHEDULER_SECRET` / `TALMO_PUBLIC_BASE_URL`

## 残件・既知の制約
1. 本番DBへの migration 適用(未実施。`db:migrate` と managed bootstrap 手順に従う)。
2. メール送信サービスの契約・送信ドメイン認証(SPF/DKIM/DMARC)・APIキー設定(未実施)。未設定の間はリンクコピー運用。
3. 外部cron(定時実行)の設定(未実施)。未設定の間は、締切前/締切の通知とメール再送が自動で動かない(募集・公開・承認・明細公開のin-appは即時)。
4. 公開APIのIP/ID別レート制限はプロセス内メモリ(複数インスタンスでは各インスタンスごと)。DB側の制限(再設定 3件/時間、本人確認 5回)が最終防衛。
5. 既存の「ログイン後のパスワード変更」画面は今回の方針(12文字・漏えい語)へは未統一。
6. 店長ロールの招待は担当店舗の割当が別途必要。
7. 通知メールの配信停止リンク(ワンクリック)は未実装。受信設定は「お知らせ」画面で変更。

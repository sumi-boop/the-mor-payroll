# TALMO 顧客の発行(法人・初店舗・最初の給与担当)

契約前に、事業者(CLAIRE LAB)が手元の端末から実行する。初回アカウント発行のための顧客セルフ登録画面・APIは無い。発行後は、本人が公式料金ページで契約できる。CLIはメールを送らず、決済にも触れない。

## 作るもの・作らないもの

| 作る(1回の実行で全部か、何も作らないか) | 作らない |
|---|---|
| 法人、店舗(名前だけ。他はDBの既定値)、給与担当の利用者、認証用メール(暗号化・**未確認**)、監査記録 `customer_provisioned`(IDのみ) | 従業員、店舗への所属・担当、シフト・勤務・給与の設定、契約(billing)、招待、通知 |

初期パスワードは乱数を bcrypt で保存するだけで、誰も知らない。本人が正規の再設定で設定する。

## 前提(本番で初めて使う前に、承認を得て人が確認する)

1. **migration `20261225000100_company_user_contact` を適用済み**(手順は `MANAGED_POSTGRES_CUTOVER_RUNBOOK.md` の bootstrap。計画 → 適用)。従業員の無い利用者にも認証用メールを持たせる変更で、未適用ならCLIは停止する。アプリも同じ版をデプロイする。
2. **本番アプリの再設定メールが動く設定**。無いと本人にメールが届かない。
   - `TALMO_PUBLIC_BASE_URL`
   - `TALMO_PII_ENCRYPTION_KEY_V<n>`(と必要なら `TALMO_PII_CURRENT_KEY_VERSION`)
   - `TALMO_EMAIL_PROVIDER=resend` / `TALMO_EMAIL_FROM` / `TALMO_EMAIL_API_KEY`(送信ドメイン認証を含む)
   - 定時実行(`TALMO_SCHEDULER_SECRET` と外部cron)。申請直後の送信が失敗した場合の再試行に使う
3. `TALMO_ENFORCE_SUBSCRIPTION` が `false` でないこと(支払前に業務APIを使わせない)。
4. CLIの端末には、**アプリと同じ暗号鍵と鍵版**を環境変数で渡す。違う鍵で発行すると、本人宛てのメールが送れない(配信が `crypto_decrypt` で失敗し、再実行も「復号できません」になる)。CLIは鍵の一致までは検査できない。
5. 業務メールは、**本人のものであることを事前に本人へ確認**してから使う。

## 入力ファイル

本人の情報は引数に書かない。自分だけが読めるJSONファイルにする(`chmod 600`。緩いと拒否)。リポジトリの外に置き、終わったら削除する。

```json
{
  "companyName": "架空商事株式会社",
  "storeName": "架空・本店",
  "payrollUserName": "架空 給与子",
  "loginId": "kakuu-payroll",
  "email": "payroll@example.invalid"
}
```

`loginId` は半角英数字と `. _ + - @` で3〜64文字(小文字にして保存)。ほかの項目は受け付けない。

## 実行

管理接続URL(DB管理ロール。`talmo_app` / `talmo_batch` は不可)と暗号鍵は、シェル履歴に残らない方法で環境変数に入れる(例: パスワードマネージャからの注入、`read -rs`)。ローカル以外は `sslmode=require` 以上が必須。URLのパラメータは `sslmode` / `sslrootcert` だけ。

```bash
# 1) 事前確認(読み取り専用。何も書かない)
npm run --silent ops:customer-provision -- --input "$INPUT" --url-env TALMO_ADMIN_URL \
  --expect-host <host> --expect-database <db>
# => {"result":"dry_run_ready"}

# 2) 適用(接続先を読み上げて確認してから)
TALMO_CUSTOMER_PROVISION_ACK='APPLY-TALMO-CUSTOMER-PROVISION:<host>/<db>' \
  npm run --silent ops:customer-provision -- --input "$INPUT" --url-env TALMO_ADMIN_URL \
  --expect-host <host> --expect-database <db> --apply
# => {"result":"provisioned","companyId":"..."}
```

出力は結果と法人IDだけ。失敗時は固定の文とエラーコードだけを出す(終了コード1)。

## 重複と再実行

- 同じ内容の再実行・同時実行は `already_provisioned`(何も変えない)。本人がパスワードを設定した後も同じ。通信が切れて結果が分からないときは、そのまま再実行してよい。
- ログインIDが使用済み、または同じ法人名(空白・大文字小文字・全半角の違いは同一とみなす)があるのに内容が一致しない場合は停止する。
  - 打ち間違いを直す機能や削除機能は無い。自動で直さず、担当者が現状を確認して個別に判断する。
  - 別の会社が同じ商号の場合は、区別できる法人名(例: 所在地を付ける)にする。
- 同じメールアドレスが別の法人で使われているかは検査しない(暗号化されているため)。

## 本人の手続き(事業者が案内する)

事業者は**ログインIDと `<公開URL>/forgot-password`** を本人へ伝える(パスワードやリンクは渡さない)。

1. 本人が `/forgot-password` でログインIDを入力する。
2. 登録した業務メールに届くリンク(30分・1回限り)でパスワードを設定する。この時点で連絡先が確認済みになる。届いたことを本人に確認する。
3. ログインし、パスキー(または認証アプリ)を登録する(給与担当は必須)。
4. `<公開URL>/pricing` から本人が契約する。支払が有効になるまで業務の操作は使えない。

届かない場合: 申請の画面は、失敗しても同じ応答を返す。上の「前提」の設定と送信状況(配信の `status` / `blockedReason` / `lastErrorCode`)を確認する。有効なリンクがある30分間は再申請しても新しいメールは作られず、申請は1時間に3回まで。

## 制約

- この給与担当は従業員レコードを持たない。本人の打刻・シフト・個人ページは使えず、個人ページの認証用メール変更も使えない(メールの変更手段は現状無い)。
- 1つのログインIDで作るのは1法人・1店舗・1給与担当。CLIは、追加の店舗、従業員名簿、所属、店長割当を作らない。
- 現行版の管理画面・APIには、店舗と従業員を新規作成する入口が無い。店舗、従業員名簿と所属・店長割当の初期登録は、CLAIRE LABが事前確認済みの情報をもとに、管理作業として引き受ける。
- 登録済みの従業員への招待は、給与担当のメニューから行える。

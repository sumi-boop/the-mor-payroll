# TALMO DB接続制限・最小権限 runbook

優先項目6の一部。この文書は**準備と手順**であり、本書の作成時点で Render の設定・本番DB・本番migrationには**何も実行していない**。各手順は、承認を得て運用者が実施する。

## 1. 役割とURL(実行時は APP_DATABASE_URL だけ)

| 用途 | ロール | 接続先の環境変数 | 置き場所 |
| --- | --- | --- | --- |
| アプリ(通常実行・cron/worker) | `talmo_app`(NOBYPASSRLS・DDL不可) | `APP_DATABASE_URL` | Renderの環境変数(アプリ) |
| バッチ・移行・break-glass | `talmo_batch`(NOBYPASSRLS) | `TALMO_BATCH_DATABASE_URL` | 運用端末・使い捨てジョブ。起動ラッパーのみが前提確認に使い、Next本体には渡さない |
| migration・管理 | DB管理ロール(テーブル所有者・RLS対象外) | `DATABASE_URL` | **運用端末のみ**。アプリの実行環境には置かない |
| バックアップ | 読み取り用の管理(所有者)ロール | `TALMO_BACKUP_DATABASE_URL` | バックアップ実行端末のみ |

- `src/lib/db.ts` は `APP_DATABASE_URL` だけを読む。**`DATABASE_URL` や `TALMO_BATCH_DATABASE_URL` へのフォールバックは無い**(未設定なら起動時に停止)。
- 本番の起動時検査(§3)は、`DATABASE_URL` が実行環境にあれば**起動を拒否**する(`admin_url_present`)。`TALMO_BATCH_DATABASE_URL` はアプリ本体で拒否(起動ラッパーだけが保持し、子プロセスの環境から取り除く)。
- `APP_DATABASE_URL` のユーザーが `talmo_app` でない場合も起動拒否(`app_db_wrong_role`)。

## 2. 最小権限の再点検(migration `20261217000700_two_factor_auth` §13)

確認した結果と、今回の変更:

- `talmo_app`: DDL・TRUNCATE・TRIGGER・REFERENCES なし。`_prisma_migrations` は変更不可。
- `talmo_app` の **DELETE を、実際に行を削除する4表(`holiday_dates`・`payroll_run_lines`・`shift_assignments`・`store_staffing_requirements`)だけに限定**。以前は勤怠・給与確定(`payroll_runs`)・打刻・修正申請・変更履歴などにもDELETEがあり、アプリの不具合・乗っ取りで消せた。今回これらから `REVOKE DELETE` した(アプリのコードはこれらを削除しないことを確認済み。`tests/talmo/phase-b-rls.test.ts` が権限を実DBで検査)。
- `talmo_batch`: `audit_logs` の UPDATE を剥奪(追記専用化)。法人単位の削除・エクスポート運用のため DELETE は残す(理由は Phase B 文書)。
- 2FA・break-glass の表(`user_two_factor`・`two_factor_recovery_codes`・`break_glass_events`): **どのロールにも表権限なし**。アクセスは SECURITY DEFINER 関数のみ。`app_auth.break_glass_execute` は `talmo_batch` のみ(承認の署名はDB内で検証)。承認者の秘密表 `app_private.break_glass_approver`・変更関数 `app_private.break_glass_mutate`・HMAC関数は app/batch とも不可視・実行不可(`talmo:db:privilege-audit` が検査)。
- すべての `app_auth` 関数は PUBLIC から実行権限を剥奪済み。

点検コマンド(読み取りのみ・値は読まない):
```bash
TALMO_AUDIT_DATABASE_URL=<管理ロールの接続先(TLS)> npm run ops:db-audit          # error は失敗、warn は注意
TALMO_AUDIT_DATABASE_URL=... npm run ops:db-audit -- --strict                     # warn も失敗扱い
```
検査項目: ロール属性・ロールの所属・CREATE権限・TRUNCATE等・DELETEの許可リスト・追記専用・2FA表の直接権限・関数のPUBLIC実行・RLS有効・`_prisma_migrations`・接続数上限・ロール単位のタイムアウト。

### ロール単位の接続数・タイムアウト(DB側の最後の枠)
`prisma/ops/role-limits.sql`(冪等)を管理ロールで実行する。

| ロール | CONNECTION LIMIT | statement | lock | idle in transaction |
| --- | --- | --- | --- | --- |
| talmo_app | 40 | 90s | 10s | 120s |
| talmo_batch | 8 | 15min | 30s | 5min |

アプリ側の既定(§4)より少し緩く、通常はアプリ側が先に働く。台数を増やすときは `talmo_app` の上限を見直す(目安: `DB_POOL_MAX × web台数 + worker × 台数 + 余裕`)。戻す: `prisma/rollback/role-limits.down.sql`。**Render Postgres で ALTER ROLE が許可されることを、ステージングで先に確認すること**(マネージドの権限制約で一部が拒否される場合は、アプリ側の設定だけで運用し、その旨を記録)。

## 3. 起動時の環境変数検査(fail closed)

`src/instrumentation.ts`(本番の `next start`)と `scripts/talmo-start.ts`(起動ラッパー)が、起動前に検査する。不備があれば**サーバーを起動しない**。出力はコードと環境変数の**名前だけ**(値・接続文字列は出さない)。

| コード | 拒否する状態 |
| --- | --- |
| `session_secret_missing/short/weak` | `SESSION_SECRET` が未設定・32文字未満・単純(同一文字の繰り返し・見本らしい語・種類が少ない) |
| `pii_key_*` / `totp_key_*` | PII鍵・TOTP鍵が未設定・形式不正(32バイトbase64でない)・弱い(種類の少ない/連番) |
| `totp_key_reused` | TOTP鍵がPII鍵(いずれの版)や `SESSION_SECRET` と同じ値 |
| `email_capture` | `TALMO_EMAIL_PROVIDER=capture`(送信せず捨てる試験用) |
| `scheduler_unprotected` / `scheduler_secret_weak` | `TALMO_SCHEDULER_SECRET` が未設定・短い・弱い |
| `app_db_url_missing/invalid` / `app_db_wrong_role` | `APP_DATABASE_URL` が未設定・解釈不能・ユーザーが `talmo_app` でない |
| `app_db_tls_required` | `APP_DATABASE_URL` が `sslmode=require/verify-ca/verify-full` でない(`disable/allow/prefer/no-verify`・指定なし・綴り誤り)。**内部ホスト(Render の `dpg-…`)も外部ホストも同じ。例外はループバック(127.0.0.1等。手元の使い捨てDB)のみ** |
| `admin_url_present` / `batch_url_present` / `app_url_is_admin` / `app_url_is_batch` | `DATABASE_URL`・`TALMO_BATCH_DATABASE_URL` が実行環境にある/アプリ用URLが同じ資格情報 |
| `db_limits_invalid` | プール・タイムアウト・application_name の値が範囲外 |
| `public_base_url_not_https` | `TALMO_PUBLIC_BASE_URL` がhttps originでない |

注意(警告・起動は止めない): `app_db_tls_unverified`(`sslmode=require` は暗号化するが、`TALMO_DB_SSL_CA_PEM` を渡さない限りサーバー証明書を検証しない)。外部ホストでは `verify-full` + `TALMO_DB_SSL_CA_PEM` を推奨。

### 3.1 TLSの指定(内部・外部とも必須。平文の例外は**ない**)
- `sslmode=require`: TLSで暗号化する(Render 内部ホスト `dpg-…` も、公式の仕様どおり `require` でTLS接続する)。`TALMO_DB_SSL_CA_PEM` を設定すると、そのCAで証明書も検証する。
- `sslmode=verify-ca` / `verify-full`: 常に検証する(`verify-full` はホスト名も)。CAは `TALMO_DB_SSL_CA_PEM` かOSの信頼ストア。
- `disable` / `allow` / `prefer` / `no-verify` / 指定なし / 綴り誤り: **起動拒否**(`buildPgConfig` も、綴り誤りを平文接続へ黙って落とさず例外にする)。以前の案にあった「内部ホストだけ `sslmode=disable` を許す」例外(`TALMO_ALLOW_PLAINTEXT_INTERNAL_DB`)は**完全に撤去**した。`scripts/lib/managed-db.ts` の `parseTarget`(bootstrap・移行ツール)も同じ規則で、内部ホストの `disable` を受け付けない。
- 切替前の確認: 現行の本番設定が `sslmode=disable` のままなら、**今回のコードをデプロイすると起動が拒否される**。デプロイ前に `APP_DATABASE_URL`・`TALMO_BATCH_DATABASE_URL` を `?sslmode=require` へ変更し、ステージング(または切替前の本番の別環境)で `/api/health` を確認すること(Renderの設定変更は運用者が承認後に実施。本変更では行っていない)。

事前確認(何にも接続せず、何も書かない):
```bash
npm run ops:check-env                         # 現在の環境変数
npm run ops:check-env -- --env-file=./prod.env  # dotenv形式のファイル(値は表示しない。ファイルはGit管理外・用後に削除)
```
**重要**: 本番デプロイでこの検査が有効になる。`TALMO_PII_ENCRYPTION_KEY_V1`・`TALMO_TOTP_ENCRYPTION_KEY_V1`・`TALMO_SCHEDULER_SECRET` を**デプロイ前に**Renderに設定しないと起動できない(`render.yaml` に `sync:false` で追加済み)。

## 4. 接続プールとタイムアウト(アプリ・cron/worker共通の既定値)

`src/lib/config/dbConfig.ts`。環境変数で上書き可(範囲外は起動拒否)。

| 環境変数 | web | worker | batch | 範囲 |
| --- | --- | --- | --- | --- |
| `DB_POOL_MAX` | 10 | 4 | 4 | 1–50 |
| `DB_STATEMENT_TIMEOUT_MS` | 30000 | 60000 | 300000 | 1000–600000 |
| `DB_LOCK_TIMEOUT_MS` | 5000 | 5000 | 10000 | 100–60000 |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | 60000 | 60000 | 120000 | 1000–600000 |
| `DB_IDLE_TIMEOUT_MS` | 30000 | 30000 | 30000 | 1000–600000 |
| `DB_CONNECTION_TIMEOUT_MS` | 10000 | 10000 | 20000 | 1000–60000 |
| `DB_APPLICATION_NAME` | `talmo-web` | `talmo-worker` | `talmo-batch` | 英小文字・数字・`._-`(63文字まで) |

- `application_name` は `pg_stat_activity` で接続元を識別するための名前(接続制限・調査に使う)。
- 定時処理(`/api/internal/scheduler/tick`)はWebと同じプロセスで動くため web の値が適用される。独立したworkerを作る場合は `worker` 既定値を使う(`readDbLimits(env, "worker")`)。
- バッチ系CLI(break-glass・backup・restore-rehearsal・db-audit)は `batchClientConfig()` でタイムアウト・application_name つきの接続を使う。長時間のDDLを含む移行スクリプト(`managed-db.ts`・`legacy-migration.ts`・`cutover.ts`)は意図的にステートメントタイムアウトを付けていない(ロール単位の枠 `talmo_batch` 15分のみ)。
- TLS: §3.1 を参照(内部・外部とも `require` 以上。`verify-*` と CA 指定の `require` は証明書を検証)。pgの `connectionString` は使わず項目ごとに渡し、URLの `sslmode` が意図せず解釈し直されないようにしている。

## 5. Render Postgres の外部接続制限 runbook(**実設定変更はしない。承認後に運用者が実施**)

目的: Render Postgres の外部接続の許可元(Inbound IP Rules)を「全許可(0.0.0.0/0)」から、**必要なIPだけ**へ絞る。アプリは同一リージョンの **Internal Database URL**(Render内部接続)に切り替える。

### 5.1 事前検証(変更前。変更権限は不要)
1. **現状の記録**(スクリーンショット可): Postgres → Info/Access Control の Inbound IP Rules(現在の許可元)、External/Internal URLのホスト名・ポート、PostgreSQLバージョン、プラン。
2. **誰が・どこから接続しているか**を洗い出す:
   - アプリ(Renderのweb service): 同一リージョン・同一アカウントなら Internal URL で到達可能か確認(ホスト名が外部用 `…render.com` でなく内部用か。リージョンが一致しているか)。
   - 運用端末(migration・バックアップ・復元リハーサル・break-glass): 固定の送信元IP(会社の固定IP/VPN/踏み台)。動的IPなら、固定できる踏み台を先に用意する。
   - その他(BIツール・開発者のローカル・CI): 一覧化し、不要なものは接続を止める。
   - 接続元の実績: DBで `SELECT application_name, usename, client_addr, count(*) FROM pg_stat_activity GROUP BY 1,2,3;` を**営業時間中に数回**実行し、想定外のアドレスがないか確認(`talmo-web` 等の `application_name` が付くので識別しやすい)。
3. **Internal URL での疎通を、ステージング(または本番の別DB)で先に確認**: `APP_DATABASE_URL` を Internal URL に変えた状態で `/api/health` が `ok`、ログイン・主要操作ができること。Internal接続のTLS(`sslmode=require` 以上)が通ること。
4. **ロールバックの材料を用意**: 変更前のInbound IP Rulesの完全なコピー、変更前の `APP_DATABASE_URL`(External)、運用端末の現在の送信元IP(`curl -s https://api.ipify.org` など。**自分のIPが許可リストに入っているか**を必ず確認)。
5. **作業時間帯**: 利用の少ない時間。承認者・実施者・連絡先をチケットに記録。直前に**暗号化バックアップを取得し、復元リハーサルが通っている**こと(docs/TALMO_BACKUP_RESTORE_RUNBOOK.md)。

### 5.2 変更(承認後)
1. アプリの `APP_DATABASE_URL` を **Internal URL**(`?sslmode=require` 以上)に変更して再デプロイ → `/api/health`・ログイン・打刻を確認。**この時点ではまだ外部の許可は変えない**(アプリが外部URLに依存していないことを先に確認する)。
2. Inbound IP Rules に、必要な固定IP(運用端末・踏み台)を**個別に追加**(/32)。
3. 全許可(`0.0.0.0/0`)のルールを**削除**。他に不要なルールも削除。
4. 変更時刻・変更前後のルールをチケットに記録。

### 5.3 疎通確認(変更直後)
- アプリ: `/api/health` が `ok`、ログイン、主要操作(打刻・シフト閲覧)、`/api/internal/scheduler/tick` が成功。`pg_stat_activity` の `application_name='talmo-web'` の接続が `client_addr` Render内部のアドレスであること。
- 許可したIPの運用端末から: `psql` で接続でき、`npm run ops:db-audit` が通る。
- **許可していないIPから拒否される**こと(例: 許可リスト外のネットワークから接続を試み、タイムアウトまたは拒否になる)。
- 15分間、アプリのエラー率・接続エラー(`connection timeout`・`no pg_hba.conf entry`)を監視。

### 5.4 ロールバック(いずれかの条件で即時実施)
条件: `/api/health` が連続して失敗/ログイン不可/接続エラー率の急増/運用端末が必要な作業に入れない/想定外の接続元が判明して業務が止まる。
1. Inbound IP Rules を、事前に記録した**変更前のルールへ戻す**(必要最小限の一時的な追加でもよい。まずアプリの復旧を優先)。
2. 必要なら `APP_DATABASE_URL` を変更前のExternal URLへ戻して再デプロイ。
3. `/api/health`・ログインを確認 → 原因を調べてから、再度 §5.1 からやり直す。
4. 経緯をチケットに記録。

### 5.5 変更後の運用
- 許可IPの棚卸しを四半期ごと。運用者の退職・端末変更でIPを入れ替える。
- 新しい接続元(新環境・新ツール)は、許可の前にチケットで承認。
- 可能なら将来の強化: 踏み台経由のみ・IP許可の代わりに専用の接続プロキシ。

## 6. 外部サービス・Render設定の変更は未実施
本書・今回の変更では、Renderの設定・環境変数・DBのIP許可、本番DBへのmigration・`ALTER ROLE` は**一切実行していない**。本番で残る作業は、完了報告の「本番で残る具体的作業」を参照。

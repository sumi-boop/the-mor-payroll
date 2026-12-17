# マネージドPostgreSQL 初期化・旧SQLite移行・切替 運用手順書

対象: Render PostgreSQL 17(管理ロールは **NOSUPERUSER / CREATEROLE / NOBYPASSRLS**、新規DBは空)。現行本番は SQLite(`/data/prod.db`)のまま。
前提文書: `docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md`

## 0. 最初に読むこと(重要)

- **本書のスクリプトは、確認値(acknowledgement)なしには本番DBへ何も書きません。** 既定は計画(dry-run)です。
- **本番でのスクリプト実行・デプロイ・切替は、スクリプトも本書も自動では行いません。** 各手順は人が、承認を得てから実行します。
  このリポジトリの変更(スクリプト・テスト・文書)を作った時点では、外部DB・本番ファイル・認証情報・ネットワークには一切触れていません。
- 切替(アプリの `APP_DATABASE_URL` 差し替え・旧SQLite版の停止)は**オーナー承認後**にだけ行います(§7)。`render.yaml` は既存サービス(`the-mor-payroll`)をPostgreSQL版へ切り替える定義になっていますが、**適用・デプロイは承認後に人が行います**(§7)。`DEPLOY.md` は停止用のままです。

| 用途 | コマンド | 既定 | 書込に必要なもの |
|---|---|---|---|
| ロール作成+migration | `npm run db:managed:bootstrap -- ...` | 計画のみ | `--apply` + `TALMO_MANAGED_BOOTSTRAP_ACK` |
| 旧SQLite→PostgreSQL 移行 | `npm run db:legacy:migrate -- ...` | dry-run | `--apply` + `TALMO_LEGACY_MIGRATION_ACK` |
| 移行後の検証(読み取り専用) | `npm run db:legacy:verify -- ...` | — | 書込なし。不一致で終了コード1 |

接続URL・パスワードは**環境変数**で渡し、コマンド引数・ログ・チケットに書きません(`--url-env <環境変数名>`)。出力は接続先を `host/database` までしか表示せず、URL全体・パスワード・SCRAM検証子を出しません。

## 1. ロールと権限の設計(Render管理ロールの制約への適合)

Render の管理ロールは BYPASSRLS を付与できません。そのため **`talmo_app` も `talmo_batch` も NOBYPASSRLS** です。

| ロール | 属性 | できること |
|---|---|---|
| 管理ロール(Render) | NOSUPERUSER / CREATEROLE / NOBYPASSRLS | テーブル所有者・migration実行。RLSは「所有者」として対象外。**アプリには絶対に使わない** |
| `talmo_app` | LOGIN / NOBYPASSRLS / 非所有 | アプリの通常接続。`app_auth.enter_tenant(法人, 利用者)` の検証済みコンテキスト内だけでDML。DDL・TRUNCATE不可 |
| `talmo_batch` | LOGIN / NOBYPASSRLS / 非所有 | 旧データの一回限りの移行、法人単位のエクスポート/削除。**テナント表は `app_auth.enter_tenant_system(法人)`(検証済み・1トランザクション1法人)の中でだけ**読み書き。旧(legacy)表は法人コンテキストの外でだけ。`companies`は変更不可、`_prisma_migrations`に触れない |

- migration `20261216000300_phase_b_batch_no_bypass` が `talmo_batch` 用ポリシー(`tenant_isolation_batch` / `legacy_batch_outside_tenant`)を追加します。**法人をまたいだ全件読取はできません**(バイパスの代替ではなく、1法人ずつの検証済みコンテキスト)。法人の作成・オンボーディングは管理ロールで行います。
- ロールの属性は ALTER で直しません(非スーパーユーザーは BYPASSRLS 等の属性を変更できないため)。既存ロールに想定外の属性があれば bootstrap は**停止**し、人が判断します。

## 2. 事前準備(人手・本番に書かない)

1. **不変のSQLiteバックアップとSHA-256**(本番DBを止められる時間帯に、運用者が実施)
   - 読取専用の一貫したコピーを作る(例: `sqlite3 /data/prod.db "VACUUM INTO '/backup/prod-YYYYMMDD.db'"`。稼働中のファイルをそのまま `cp` しない)。
   - コピーに `chmod 444`、置き場所を書込禁止にし、**2か所**に保存(保管場所は組織の方針に従う)。`-wal` / `-journal` が残っていないこと。
   - `shasum -a 256 prod-YYYYMMDD.db` を記録し、**別の担当者が独立に再計算して一致を確認**する(§6 dual evidence)。
   - バックアップの取得時刻と、以降の旧アプリの更新を止める/記録する運用(取得後の更新は移行に含まれないため、切替前に差分の扱いを決める)。
2. **秘密情報の用意**: 32文字以上のランダム値を2つ(`talmo_app` 用・`talmo_batch` 用。互いに異なり、管理ロールとも異なる)。パスワードマネージャ等から環境変数へ。ローカル既定値は使用不可(ツールが拒否)。
3. **ノード**: Node 22.13 以上(組込み `node:sqlite` を使用。`better-sqlite3` 等は導入しない)。
4. **接続の種類を区別する**(どちらも接続先の `--expect-host` / `--expect-database` との完全一致が必須):
   | 用途 | 接続先 | sslmode |
   |---|---|---|
   | **bootstrap(§3)・手元からの検証(§5)**。管理ロール等 | Render の **External(外部)URL**(`*.render.com`) | **`require` 以上が必須**(`verify-ca` / `verify-full` も可)。**`disable` は拒否** |
   | **本番 Render Web Service(§7)**。`APP_DATABASE_URL` / `TALMO_BATCH_DATABASE_URL` | 同一リージョンの **Internal(内部)ホスト**(`dpg-…`。ドットなし) | 内部ホストに限り **`sslmode=disable` を許可** |

   `disable` の許可条件(ツールが機械的に強制): ホスト名が厳格な形式 `^dpg-[a-z0-9]+(?:-[a-z0-9]+)*$`(ドット・IP・大文字・不正文字・類似名は不可)で、かつ `--expect-host` / `TALMO_EXPECT_DB_HOST` と**完全一致**。それ以外のホスト(外部ホスト・一般ホスト・IP)で `disable`・未指定・`prefer` などを指定すると拒否される。
   理由: 内部ホストは Render のプライベートネットワーク内の通信で、Node の `pg` は `sslmode=require` を証明書検証つき(verify-full 相当)として扱い、Render 内部の自己署名証明書で `self-signed certificate` となり接続できないため(psql の `require` は暗号化のみで検証しないため成功する)。外部経路でこの例外は使わない。ユーザー・DB名・ホストの照合、秘密値の伏せ字、fail-closed は変わらない。

## 3. 空DBゲート → bootstrap

```bash
export DATABASE_URL='postgresql://<admin>:<pw>@<host>/<db>?sslmode=require'   # 管理ロール
export TALMO_APP_DB_PASSWORD='...'    # 32文字以上
export TALMO_BATCH_DB_PASSWORD='...'  # 32文字以上、上と別

# (1) 計画。何も書かない。読み取り専用トランザクションで現状だけ調べる
npm run db:managed:bootstrap -- --url-env DATABASE_URL --expect-host <host> --expect-database <db>
```

計画の合格条件(終了コード0。2なら停止要因を読み、解消するまで先へ進まない):

- 管理ロールの属性表示(`createrole=true` / `bypassrls=false`)、PostgreSQL 15以上
- **DB状態が `pristine`(空)、`migrated`(全件適用済み)、または `upgradeable`(追補可能)**。想定外の既存テーブル・スキーマがあれば停止する(DROP/TRUNCATE/DELETEは発行しない)。
  `upgradeable` は、DBの `_prisma_migrations` がリポジトリのmigration列の**厳密な先頭一致**(順序・名前・checksumが一致、全件完了、ロールバックなし)で、未適用が1件以上、かつ既存テーブルの余分・不足が0、ロール属性の逸脱がないときだけ。計画は未適用のmigration名を表示し、適用は未適用分だけを `prisma migrate deploy` で適用して全事後条件を再検証する。余分なmigration・途中欠落・順序違い・checksum不一致・未完了・ロールバック済みは**停止**(自動修復しない)
- ロール `talmo_app` / `talmo_batch` が未作成、または想定どおり(属性逸脱なし)
- パスワード環境変数が有効(値は表示されない)

```bash
# (2) 適用(承認後)。確認値は接続先に結び付く: APPLY-TALMO-MANAGED-BOOTSTRAP:<host>/<db>
export TALMO_MANAGED_BOOTSTRAP_ACK='APPLY-TALMO-MANAGED-BOOTSTRAP:<host>/<db>'
npm run db:managed:bootstrap -- --url-env DATABASE_URL --expect-host <host> --expect-database <db> --apply
unset TALMO_MANAGED_BOOTSTRAP_ACK
```

適用の中身: ① ロールを LOGIN で作成/パスワード更新(パスワードは SCRAM-SHA-256 検証子にして送る。平文はサーバ・ログに出ない) → ② `prisma migrate deploy`(空のDBのときだけ。適用済みなら省略) → ③ **事後条件**を検証。

事後条件(すべて合格で終了コード0。`NG` があれば終了コード4。**アプリを接続しない**):

| 項目 | 内容 |
|---|---|
| migration-history | `_prisma_migrations` がリポジトリの全migration(`20261216000400` まで4件)と名前・checksumが一致、全件完了・ロールバックなし |
| tables / table-ownership / function-ownership | 期待する表(public 25 + legacy 7 + 履歴 + 秘密表)だけ。所有者は管理ロール。talmo_app/batch は何も所有しない |
| role:talmo_app / role:talmo_batch | LOGIN、NOSUPERUSER/NOCREATEDB/NOCREATEROLE/NOREPLICATION/**NOBYPASSRLS**。他ロールのメンバーでない |
| rls-enabled / rls-policies | 全32表でRLS有効、ポリシー64件(各表 app用+batch用)。PUBLIC向けポリシーなし、companiesはSELECTのみ |
| privileges / no-truncate-references-trigger | DB・public・legacyにCREATE不可、`app_private`・`_prisma_migrations`に触れない、`tenant_proof`実行不可、audit_logsは追記のみ、TRUNCATE等なし |
| login / no-ddl / rls-fail-closed | 各ロール本人で接続でき、`CREATE TABLE` が permission denied、法人コンテキスト無しでテナント表が0行(=バイパスしていない) |
| batch-system-context-verified | 存在しない法人では system コンテキストに入れない |

再実行は冪等です(適用済みなら migrate を呼ばず、ロールのパスワードだけ更新して事後条件を再検証)。同じ手順は**資格情報ローテーション**にも使います(§9)。

## 4. 旧SQLite → PostgreSQL 移行(7表・1トランザクション)

対象: `users` / `employees` / `employee_monthly_deductions` / `payroll_imports` / `payroll_records` / `payroll_snapshots` / `audit_logs`(移行先は `legacy` スキーマ)。TALMOの`public`表には触れません。

```bash
export TALMO_BATCH_DATABASE_URL='postgresql://talmo_batch:<pw>@<host>/<db>?sslmode=require'   # 管理ロールではなく talmo_batch
SRC=/backup/prod-YYYYMMDD.db; SHA=<記録したSHA-256 64桁>

# (1) dry-run(既定)。移行元を読取専用で読み、件数・月別合計を表示し、移行先が空でロール/スキーマが適合するか確認する
npm run db:legacy:migrate -- --source "$SRC" --expect-sha256 "$SHA" --url-env TALMO_BATCH_DATABASE_URL --expect-host <host> --expect-database <db>

# (2) 適用(承認後)。確認値は 移行先と移行元ハッシュ(先頭12桁)に結び付く
export TALMO_LEGACY_MIGRATION_ACK="MIGRATE-TALMO-LEGACY-SQLITE:<host>/<db>:${SHA:0:12}"
npm run db:legacy:migrate -- --source "$SRC" --expect-sha256 "$SHA" --url-env TALMO_BATCH_DATABASE_URL --expect-host <host> --expect-database <db> --apply
unset TALMO_LEGACY_MIGRATION_ACK
```

安全装置(いずれも停止・書込なし): SHA-256不一致/未指定、`-wal`/`-journal`残存、シンボリックリンク、`integrity_check`・外部キー違反、7表以外のテーブルや列の過不足、接続ロールが `talmo_batch` でない、移行先が空でない、移行先の列型が Phase B と不一致、確認値の不一致。

動作: 移行元を `node:sqlite` の読み取り専用で開く(読込前後でSHA-256を再計算し、変化すれば停止)。移行先は7表を `SHARE ROW EXCLUSIVE` でロックして空を再確認し、外部キーの親→子の順に **ID・時刻をそのまま** INSERT。同一トランザクション内で移行元と移行先を厳密比較し、**1つでも違えば ROLLBACK**(移行先は空のまま)。

出力(これだけ。氏名・金額明細・銀行情報・ハッシュ・URL・パスワードは出さない):
- 表ごとの件数(7表)
- 月別: `month records workMinutes totalPayment totalDeduction netPayment confirmed transferTotal`(`transferTotal` = 確定済み明細の差引支給額の合計 = 振込先一覧の合計)
- 行内容(ID・値・時刻)の総合ダイジェスト1行(SHA-256、復元不能。dual evidence の突合用)

終了コード: 0 成功 / 2 停止(前提不一致) / 3 確認値不一致 / 5 移行元と移行先の不一致→ROLLBACK / 6 実行時エラー→ROLLBACK。

## 5. 移行後の検証(読み取り専用・不一致で非0)

```bash
export TALMO_ADMIN_DATABASE_URL="$DATABASE_URL"   # 任意: 構成の事後条件も検証する場合
npm run db:legacy:verify -- --source "$SRC" --expect-sha256 "$SHA" --url-env TALMO_BATCH_DATABASE_URL \
  --expect-host <host> --expect-database <db> --admin-url-env TALMO_ADMIN_DATABASE_URL
```

- データ: 移行元(SHA固定)と移行先を、件数・行内容・月別合計で比較(読み取り専用トランザクション)。
- 構成(`--admin-url-env` と `TALMO_APP_DB_PASSWORD`/`TALMO_BATCH_DB_PASSWORD` を指定したとき): §3 の事後条件を再実行。省略した場合は省略した旨を出力する。
- **1つでも不一致・失敗があれば終了コード1、全部合格で0。**

## 6. dual evidence(二人・二経路の証跡)

1. 担当Aと担当B(別人・別端末)が、**それぞれ独立に** SHA-256 を再計算し、§4(1)のdry-runと§5の検証を実行する。
2. 次の3点が **2名で完全一致**することを記録する: 元ファイルのSHA-256 / 表ごとの件数と月別合計 / 総合ダイジェスト行。
3. 業務側(給与担当)が、旧アプリ画面の月別の「振込先一覧の合計」「確定件数」と `transferTotal` / `confirmed` を、最新2か月について目視で照合する(個人明細は出力に出ないため、集計値で照合する)。
4. 証跡(出力ログ・照合表)を保存する。ログに秘密値が含まれないことを確認してから共有する。

## 7. 切替(オーナー承認後のみ)

**以下は承認なしに実行しない。スクリプトは切替を行わない。**

前提: §3の事後条件合格 / §4で適用・§5の検証が合格 / §6の dual evidence 完了 / オーナーの切替承認(日時・担当者を記録)。

対象: 既存の Render Web サービス `the-mor-payroll`(starter / singapore / ディスク `the-mor-payroll-data` を `/data` に1GB。現行は `/data/prod.db` のSQLite)。`render.yaml` はこの既存サービス定義を保ったまま、起動を切替ラッパー `scripts/talmo-start.ts` に変えたもの。**Blueprint の適用・デプロイは承認後に人が行う(コードは行わない)。旧サービスの解約・削除、SQLiteファイルの削除/上書きは、コードにも手順にも含まない。**

1. **デプロイ直前の比較(違えば中止)**: 稼働中の `/data/prod.db` と不変バックアップ `/data/prod-before-postgres-20261216.db` を比較する。
   旧アプリを停止/読取専用にした状態で `sqlite3 /data/prod.db "VACUUM INTO '/tmp/live-check.db'"` を作り、`shasum -a 256` が不変バックアップのSHA-256(運用者が記録した値)と**一致する**ことを確認(`cmp` での直接比較でも可。稼働中ファイルをそのまま `cp` しない)。**1バイトでも違えば中止**し、バックアップを取り直して§2・§6(dual evidence)からやり直す。バックアップ自体のSHA-256も再計算し、記録値と一致することを確認する。
2. **環境変数を設定**(Render ダッシュボード。`sync:false` の項目。値をチケット・ログに書かない):
   | 変数 | 値 |
   |---|---|
   | `APP_DATABASE_URL` | `talmo_app` の接続URL。**同一リージョンの内部ホスト `dpg-…` + `sslmode=disable`**(§2-4。外部ホストなら `sslmode=require` 以上) |
   | `TALMO_BATCH_DATABASE_URL` | `talmo_batch` の接続URL(`APP_DATABASE_URL` と同じ内部ホスト・`sslmode=disable`。初回の移行・毎回の起動前確認にだけ使う。Nextには渡らない) |
   | `TALMO_EXPECT_DB_HOST` / `TALMO_EXPECT_DB_NAME` | 接続先のホスト名 / DB名(上記2つのURLと一致しなければ停止) |
   | `TALMO_SOURCE_SQLITE_PATH` | `/data/prod-before-postgres-20261216.db`(**`prod.db` ではなく不変バックアップ**) |
   | `TALMO_SOURCE_SHA256` | 運用者が記録・二重確認したSHA-256(64桁) |
   | `TALMO_LEGACY_MIGRATION_ACK` | `MIGRATE-TALMO-LEGACY-SQLITE:<host>/<db>:<SHA先頭12桁>`(§4と同じ) |
   | `TALMO_CUTOVER_MARKER_PATH` | `/data/talmo-cutover-complete.json`(非秘密のマーカーの置き場所) |
   | `SESSION_SECRET` | 既存の値を維持(`render.yaml` は `generateValue`。既に値があるので変更しない) |
   **`DATABASE_URL`(管理ロール)は設定しない。** 設定されていると起動ラッパーが拒否する。`.env`系・ビルドにも管理URLは置かない。
3. **事前確認(任意・推奨)**: Render Shell等で `npx tsx scripts/talmo-start.ts --check-only` を実行すると、必須envの検証・(初回なら)移行・読み取り専用検証・マーカー作成までを行い、Next は起動しない。本番の初回移行を兼ねるため、これも承認後にだけ実行する。
4. **デプロイ**(承認後): `render.yaml` を適用/再デプロイ。ビルドは `npm ci && npx prisma generate && npm run build`。起動は `npx tsx scripts/talmo-start.ts`:
   - 必須envが1つでも欠ける/`DATABASE_URL`がある/URLのユーザーが `talmo_app`・`talmo_batch` でない/ホスト・DB名が不一致 → 何もせず停止(終了コード2)。
   - **初回(マーカー無し)のみ**: 不変バックアップを §4 の移行ツール(1トランザクション・不一致はROLLBACK)で移行 → 読み取り専用検証 → `/data` にマーカー(移行元SHA・移行先host/DB・migration版・証跡ダイジェスト・完了時刻。パスワード・URLは含まない)を原子的に作成 → Next 起動。**どこかで失敗したらマーカーは作られず、Next は起動しない**(Renderはヘルスチェック失敗で旧インスタンスを維持する)。
   - **2回目以降**: マーカーがSHA・移行先と一致しない、またはマーカーの `schemaMigrations` がリポジトリのmigration名と(順序・内容まで)完全一致しなければ拒否(終了コード3)。一致しても**毎回**、次を**読み取り専用**(DDL/DMLなし)で確認し、すべて合格したときだけ Next を起動する(不合格は終了コード5):
     - 移行元SQLiteが通常ファイルで存在し、SHA-256が env・マーカーと一致、`-wal`/`-journal` がない(SQLiteは開かず、内容も変更しない)
     - `TALMO_BATCH_DATABASE_URL` で接続でき、`current_user` が `talmo_batch`(host/DB/ユーザーは起動時の検証どおり)
     - `_prisma_migrations` がリポジトリの全migrationと名前・checksum・完了状態で一致(余分・欠落・失敗・ロールバック済みなし)。`talmo_batch` は履歴表に触れないため、読み取り専用関数 `app_auth.migration_history()`(migration `20261216000400`。talmo_batch のみ実行可)で確認する
     - `legacy` の7表が存在し、列・型がPhase B定義と一致、バッチ用ポリシーがある
     - **データの完全一致は要求しない**。切替後の正当な更新(旧管理者の取込・確定・給与更新など)があっても再起動できる。マーカーの `evidenceDigest` は初回移行時の証跡として保持され、更新されない。
   - 移行は成功したがマーカー作成前に落ちた等で、移行先が空でないのにマーカーが無い場合、ラッパーは移行を拒否して停止する(追記・上書きしない)。§8 に従い、DB管理者が承認のうえで状態を確認して対処する。
5. **スモーク**(デプロイ後): ログイン、従業員一覧、給与明細1件のPDF、振込先一覧の合計が§6の値と一致すること。ログに「検証合格」「マーカーを作成しました」があり、秘密値が出ていないこと。
6. **受入まで保持**: SQLite原本(`prod.db`)・不変バックアップ・旧サービス(旧デプロイ/旧環境)は**受入完了まで残す**。ロールバックは§8(アプリを旧SQLite版へ戻す)。**旧サービスの解約・削除や、SQLiteファイルの削除は別途の承認事項で、本書のスクリプトでは一切行わない。**
7. 受入後: `TALMO_BATCH_DATABASE_URL`・`TALMO_LEGACY_MIGRATION_ACK` を無効化/ローテーション(§9)。

> **順序の注意**: マーカーはリポジトリの全migration名を記録し、以後の起動で完全一致を要求する。したがって初回起動の**前に**、§3 の bootstrap でリポジトリの全migration(`20261216000400` まで)を適用しておくこと。初回起動後にmigrationを追加する場合は、次の §7-A に従う(マーカーの再作成・手編集は行わない)。

## 7-A. 初回起動後にmigrationが追加されたとき(マーカーの schemaMigrations 更新)

**症状**: 追加migrationを含むコードを再デプロイすると、起動ラッパーが「マーカーの `schemaMigrations` がリポジトリと不一致」で停止する(終了コード3)。これは安全側の停止で、Next は起動しない(Renderは旧インスタンスを維持する)。

**方針**: 追加migrationはPostgreSQLへ **managed bootstrap(§3)で適用** し、適用済みであることを**読み取り専用で検証できた後にだけ**、マーカーの `schemaMigrations` を更新する。マーカーを先に更新したり、手で編集・削除・再作成したりしない(移行元SHA・証跡ダイジェスト・初回 `completedAt` の来歴が失われる)。このツールもDBへは書かない(DDL/DMLなし)。SQLiteも変更しない。

**前提(すべて満たす。1つでも欠けたら中止)**
- オーナーの承認(日時・担当者を記録)。本番のDB・Renderへの操作は人が行う。
- 追加migrationのレビュー済み。**加算のみ**であること(既存表の破壊・DROP/TRUNCATE/DELETEなし)。
- 追加migrationのSQL・checksumは**リポジトリのファイルと同一**(適用後の編集は不可。ツールは名前とchecksumを検証する)。
- マーカーの `schemaMigrations` が、リポジトリのmigration列の**厳密な先頭一致**(順序・名前が一致し、末尾に新規が足されているだけ)。それ以外(順序違い・途中欠落・未知名・リポジトリより多い)は**更新対象外**で拒否される(終了コード3)。この場合は更新せず、原因を調べてオーナーが決裁する。
- `TALMO_SOURCE_SQLITE_PATH`(不変バックアップ)がSHA-256どおり無変更で存在する。

**手順**

1. **マーカーの控え**: `/data/talmo-cutover-complete.json` を別の場所へコピーして内容を記録する(ツールも同じディレクトリに自動バックアップを作るが、人の控えも残す)。
2. **追加migrationの適用**: §3 の(1)計画 → (2)適用を実行する。計画は状態 `upgradeable` と未適用のmigration名を表示する。`upgradeable` 以外(`unexpected` 等)は停止し、§10 に従う。適用後の事後条件がすべて合格(終了コード0)であることを確認する。
3. **plan(既定・ファイル変更なし)**: 起動ラッパーと同じenv(`TALMO_BATCH_DATABASE_URL` / `TALMO_SOURCE_SQLITE_PATH` / `TALMO_SOURCE_SHA256` / `TALMO_EXPECT_DB_HOST` / `TALMO_EXPECT_DB_NAME` / `TALMO_CUTOVER_MARKER_PATH`)で、`DATABASE_URL`(管理ロール)は**設定せずに**実行する。
   ```bash
   npm run db:marker:upgrade
   ```
   ツールは、マーカーの形式・移行元SHA・移行先host/DB・証跡ダイジェスト・完了時刻を確認し、`schemaMigrations` が真の先頭一致であることを確認したうえで、**起動時と同じ読み取り専用検証**(全migration履歴の名前・checksum・完了状態、legacy 7表の定義、SQLite不変性)を行う。合格すると更新内容と**確認値**を表示して終了する(ファイルは変更しない)。
   - 終了コード0で `plan: ファイルは変更していません` と確認値が出ること。
   - 検証不合格(終了コード5)は「追加migrationが未適用」の可能性が高い。手順2へ戻る。
4. **apply(承認後)**: plan が表示した確認値を、内容(接続先host/DB・移行元SHA先頭12桁・更新前後の件数・最後のmigration名)を目視で確認してから設定して実行する。
   ```bash
   export TALMO_MARKER_UPGRADE_ACK='UPGRADE-TALMO-CUTOVER-MARKER:<host>/<db>:<SHA先頭12桁>:<更新前件数>-><更新後件数>:<最後のmigration名>'
   npm run db:marker:upgrade -- --apply
   unset TALMO_MARKER_UPGRADE_ACK
   ```
   適用の中身: ① マーカーを再読込して計画時と同一であることを確認(競合変更は中止) → ② 同じディレクトリに `talmo-cutover-complete.json.bak-<時刻>-<旧件数>to<新件数>` を作成(既存名は上書きしない。fsync・内容照合) → ③ 新内容を一時ファイルに書いてfsync → ④ `rename` で原子的に置換 → ⑤ ディレクトリfsync。**更新するのは `schemaMigrations` だけ**で、`sourceSha256`・`destHost`・`destDatabase`・`evidenceDigest`・初回の `completedAt` は元の値のまま。途中で失敗しても元マーカーは変わらない(終了コード6)。
5. **再デプロイと確認**: 再デプロイし、起動ラッパーが「検証合格」で Next を起動すること(終了コード3/5で止まらないこと)と、§7-5 のスモークが通ることを確認する。ログに秘密値が出ていないことも確認する。
6. **後始末**: バックアップファイルは受入完了まで残す(削除は別途の承認事項。ツールは削除しない)。実行ログ(確認値・終了コード・更新前後の `schemaMigrations`)を証跡として保存する。

**終了コード**: 0=成功(planの合格・適用・「更新不要」を含む) / 2=設定不備(env欠落・`DATABASE_URL`設定済み・SHA形式・相対パス・host/DB不一致・マーカー読込不可) / 3=更新対象外または確認値の不備(マーカーの形式・SHA・host/DB・ダイジェスト不一致、先頭一致でない、確認値が未設定・不一致) / 5=読み取り専用検証の不合格 / 6=書込失敗。いずれもマーカーは変更されない(6でも元マーカーは無傷。バックアップだけ残ることがある)。

**ロールバック**: 更新後に問題が出たら、アプリを止めた状態で、バックアップ(`.bak-…`)を `cp` で元のパスへ戻す(手順1の控えと内容が一致することを確認)。その場合、起動ラッパーは再び不一致で停止するため、DB側の追加migrationの扱い(§8「migrationの巻戻し」は構造のみで、公開中は実行しない)をオーナーが決裁してから進める。**マーカーの削除は行わない**(マーカー無し=初回扱いになるが、移行先が空でないため移行は拒否され停止する。§7-4)。

**このツールがしないこと**: DBへの書込(DDL/DMLなし)・migrationの適用・SQLiteの変更や削除・マーカーの新規作成/削除・Render/Git/Stripeへの接続。

## 8. ロールバック

| 状況 | 対応 |
|---|---|
| bootstrap/移行の途中失敗 | 移行は1トランザクションなので、失敗・不一致時は自動ROLLBACK(移行先は空のまま)。原因を解消し §3 計画から再実行 |
| 移行は完了したが検証で不一致(COMMIT後に発見) | **アプリを切り替えない**(旧SQLite版が現行のまま)。移行先 `legacy` の再初期化は破壊的操作のため、スクリプトは行わない。DB管理者が承認のうえ、管理ロールで `legacy` 7表を空にする(または新しい空のDBを用意し直す)→ §3 から再実行 |
| 切替後に問題 | アプリの接続を旧SQLite版へ戻す(§7で原本を保持しているため)。PostgreSQL側で受け付けた更新は旧SQLiteに存在しない点を、切替前に承認者へ説明しておく |
| migrationの巻戻し | `prisma/rollback/*.down.sql`(0300 → 0200 → 0100 の順)。**構造のみでデータは戻らない**。公開中の環境では実行しない(RLSが外れる)。実行後 `prisma migrate resolve --rolled-back <name>` |

## 9. 資格情報ローテーション

次のタイミングでローテーションする: ①切替完了後(移行に使った `talmo_batch` の資格情報を無効化) ②§3〜§5の作業で、パスワード・URLを共有端末・チケット・チャットに貼ってしまった疑いがあるとき ③担当者の異動・退職 ④定期(四半期など)。

1. 新しい32文字以上のランダム値を `TALMO_APP_DB_PASSWORD` / `TALMO_BATCH_DB_PASSWORD` に設定し、§3(1)計画 → (2)適用を再実行(冪等。パスワードだけ更新され、事後条件を再検証する)。
2. アプリのシークレット(`APP_DATABASE_URL`)を新しい値に更新して再デプロイ。旧パスワードでの接続が拒否されることを確認する。
3. 管理ロールのパスワード(Render側)も、移行作業後に再発行する(`DATABASE_URL`)。
4. `SESSION_SECRET` 等、ほかの秘密情報もこの機会に棚卸しする。
5. 移行作業用の端末・シェル履歴・環境変数から値を消す(`unset`、履歴の確認)。サーバ側のログに平文パスワードは残らない設計(SCRAM検証子で設定)だが、**接続文字列が他所に貼られていないか**を確認する。
6. `app_private.tenant_secret`(法人コンテキストの検証鍵)の本番での生成・ローテーション方針は未決(Phase B 文書 §12)。

## 10. 想定外のとき

- 計画が `unexpected` を返す: 空のDBではない/別のものが入っている。**自動で直さない**。新しい空のDBを用意するか、内容を調べてDB管理者が判断する。
- ロールの属性逸脱で停止: 管理者が内容を確認(他用途で使っていないか)。属性の変更は非スーパーユーザーにはできないため、Render側の対応または別名の新規作成を検討。
- 事後条件の `NG`: そのDBにアプリを接続しない。出力の `id` と詳細を添えて報告する。

# TALMO 商用共用基盤 Phase B: PostgreSQL / RLS / 法人境界

対象ブランチ: `claude/talmo-tenant-phase-b-20261216`
前提文書: `docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_A.md`、TALMO_01_商用共用基盤実装仕様_R2_20261216

## 0. 状態の要約

- **このブランチは PostgreSQL 専用の候補**である。SQLite 互換は残していない。
- 実行・検証したのは **ローカル使い捨て PostgreSQL 17.11（Docker `talmo-phaseb-pg-20261216`、127.0.0.1:55438）だけ**。外部 DB・クラウド・デプロイ・push・本番/顧客データには触れていない。本変更はローカル候補であり、外部への push・deploy は行っていない。
- **旧給与アプリ（SQLite）のデータ移行は未実行**である。旧表は `legacy` スキーマに隔離しただけで、データは1行も移していない（§9）。一回限りの移行ツール・マネージドPostgreSQL用 bootstrap・移行後検証コマンドは用意したが、**本番では実行していない**（既定は dry-run、確認値なしでは書かない）。手順は `docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md`。
- マネージドPostgreSQL（Render PostgreSQL 17）の管理ロールは NOSUPERUSER / CREATEROLE / NOBYPASSRLS のため、**`talmo_batch` も NOBYPASSRLS** に改めた（§5、migration `20261216000300`）。
- 実給与 fixture（`tests/fixtures/`）・金額・匿名キーは変更していない（`git status tests/fixtures` はクリーン）。実給与照合 26 件はそのまま通る。
- `render.yaml` は既存サービス `the-mor-payroll`（starter / singapore / ディスク `/data` 1GB）をPostgreSQL版へ切り替える定義（起動は `scripts/talmo-start.ts`、管理用 `DATABASE_URL` なし、秘密は `sync:false`）。**適用・デプロイは承認後に人が行う**（`docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md` §7）。`DEPLOY.md` は停止用のまま。

## 1. スキーマ構成

| スキーマ | 内容 |
|---|---|
| `public` | `companies`（法人マスタ）と TALMO の法人所有表 25 表（曜日・時間帯別の必要人数 `store_staffing_requirements` を含む。§13） |
| `legacy` | LegacyUser / LegacyEmployee / LegacyAuditLog / MonthlyDeduction / PayrollImport / PayrollRecord / PayrollSnapshot。`companyId` を持たない旧単一テナント表。TALMO 表とは混在させない |
| `app_private` | テナント証明用の秘密値 `tenant_secret`（talmo_app からは読めない） |
| `app_auth` | `enter_tenant` 等のセッション設定・検証関数 |
| `app_guard` | 整合性トリガー関数 |

Prisma モデル（Company + 法人所有 25）: Company, User, Employee, Store, StoreStaffingRequirement, StoreManager, EmployeeStore, FixedShift, ShiftPeriod, ShiftPreference, ShiftAssignment, ShiftPublication, ShiftChangeLog, TimeEvent, AttendanceCorrection, AttendanceClose, AttendanceRecord, PayTerm, PayRule, HolidayDate, MonthlyOvertimeInput, DeductionDecision, PayrollRun, PayrollRunLine, PayrollOutput, AuditLog。

## 2. companyId・索引・一意制約

- `Company` 以外の全 TALMO 表が **必須（NOT NULL）の `companyId`** を直接持つ。空文字は `length("companyId") > 0` の CHECK で拒否。
- 各表に `(companyId, ...)` を先頭にした索引・一意制約を置く（例: 従業員コード、期間、勤怠日、給与 run など）。他法人との一意性衝突を避けるため、一意制約は原則 `companyId` を含める。
- 親表には `@@unique([id, companyId])` を追加し、子表の複合外部キーの参照先にする。
- `companyId` は作成後に変更不可（`app_guard.forbid_company_change` トリガー）。
- `loginId` のみ現状は全体一意（`public.users` と `legacy.users` をまたいでトリガーで重複拒否）。法人コード付きログインは未決（§12）。

## 3. 親子 companyId 不一致の防止（3層）

1. **複合外部キー（DB 制約）**: `(parentId, companyId) → parent(id, companyId)`。28 本。`ON UPDATE RESTRICT`。別法人の親を指す子は P2003（FK 違反）で保存できない。
2. **トリガー（`app_guard.assert_same_company`）**: FK にできない「柔らかい参照」（操作者 ID、actorUserId 等）を検証。12 表に付与。ほかに `forbid_company_change`（companyId 不変）、`users_role_check`（employee / manager / payroll のみ）、loginId 横断一意トリガー。トリガー総数 38。
3. **アプリ検証**: `assertEmployeeInStore` などのサービス層検証、全 create で `companyId` を明示。URL / body の `companyId` は使用せず、セッション上のアクターの法人のみを使う。

RLS の `WITH CHECK` が第4の防壁として働き、他法人の `companyId` を持つ行の INSERT/UPDATE 自体を拒否する。

## 4. RLS

- 全 24 表に `ENABLE ROW LEVEL SECURITY` と policy `tenant_isolation`（`"companyId" = app_auth.current_company_id()`、USING / WITH CHECK）。`companies` は SELECT のみ許可。
- `legacy` 表には `legacy_only_outside_tenant`（テナント文脈が無いときだけ可視）。
- **検証済みセッション設定**: `app_auth.enter_tenant(company, user)` が
  - 該当ユーザーが存在し有効で、その法人に属することを確認し、
  - `app.company_id` / `app.user_id` / `app.tenant_proof`（DB 内の秘密値による sha256）を設定する。
  - トランザクション内での法人切替は拒否。
- `app_auth.current_company_id()` は proof が一致するときだけ法人 ID を返す。**`set_config('app.company_id', ...)` を直接偽造しても proof が合わず 0 行（fail-closed）**。`tenant_proof` は誰にも EXECUTE 権限を与えない。
- `enter_tenant_system(company)`（ユーザー無し）は `talmo_batch` のみ。`talmo_batch` は BYPASSRLS を持たないため、この**検証済み system コンテキスト**（証明つき・1トランザクション1法人・存在する法人のみ）の中でだけ、専用ポリシー `tenant_isolation_batch` によりその法人の行を読み書きできる。コンテキスト無し・偽造 `set_config` は0行（fail-closed）。`companies` は SELECT のみ。
- `find_user_by_login` / `find_user_by_id`（SECURITY DEFINER）は、ログイン・セッション復元のために RLS を迂回する唯一の読み取り経路。passwordHash を返すため公開範囲を限定している（§12）。
- **`FORCE ROW LEVEL SECURITY` は採用していない**。SECURITY DEFINER 関数の所有者（migrator）が RLS を通る必要があるため。代わりにアプリロールを「テーブル所有者ではない」ことで RLS 対象にしている。

## 5. ロール設計

| ロール | 属性 | 用途 |
|---|---|---|
| `talmo_app` | NOSUPERUSER / NOBYPASSRLS / テーブル非所有 | アプリ通常ロール。DML のみ。TRUNCATE / DDL 不可。`audit_logs`・`payroll_outputs` は SELECT, INSERT のみ（追記専用）。users / employees / stores の DELETE 不可。`companies` は SELECT のみ |
| `talmo_batch` | LOGIN / **NOBYPASSRLS** / テーブル非所有 | バッチ・一回限りの旧データ移行・法人単位のエクスポート/削除。テナント表は `enter_tenant_system` の検証済みコンテキスト内でだけ、legacy 表は法人コンテキストの外でだけ DML。`companies` は変更不可、`_prisma_migrations` に触れない。TRUNCATE・DDL 不可 |
| migration/test ロール | ローカルは `postgres`。マネージド本番は DB 管理ロール（NOSUPERUSER / CREATEROLE / NOBYPASSRLS） | DDL・migration・テストのシード。テーブル所有者（RLS 対象外）。マネージド本番では専用 `talmo_migrator` を作らず管理ロールで代用（BYPASSRLS は不要） |

- ロールは `prisma/ops/roles.sql`（冪等。ローカル使い捨て DB 用）または `scripts/talmo-managed-bootstrap.ts`（マネージド本番用。既定は計画のみ、`--apply` と接続先に結び付いた確認値が必要、DROP/TRUNCATE/DELETE なし、パスワードは環境変数から SCRAM 検証子で設定）で作成する。**migration は存在確認のみで CREATE ROLE しない**。SQL にパスワードは含めない。
- 接続文字列: アプリ実行時は `APP_DATABASE_URL`（`talmo_app`）。`DATABASE_URL`（管理ロール）はアプリコードから読まない。`src/lib/db.ts` は遅延 Proxy なのでビルド時に環境変数不要。
- ローカル専用パスワードは `scripts/lib/local-db.ts` の既定値のみ（`talmo_app_local_only_20261216` 等）。**本番では使用不可**。
- `scripts/lib/local-db.ts` の `assertLocalDisposableUrl` が、ループバックホスト以外・DB 名が `^talmo_[a-z0-9_]+$` 以外を拒否する。

## 6. アプリ層（Phase A の tenantDb を PostgreSQL/RLS 前提へ）

- `withTenant(db, who, fn)`（`src/lib/talmo/tenantContext.ts`）: トランザクションを開き `enter_tenant` を呼ぶ。トランザクション別に WeakMap で法人を束縛し、切替を禁止。userId の無い root client は 403。タイムアウト 60 秒。
- `scoped(fn)`: サービス関数を `withTenant` で包む（実装は `XxxImpl`、公開は `export const Xxx = scoped(XxxImpl)`）。
- `tenantDb`（`tenant.ts`）: 全リポジトリメソッドが `withTenant` 経由。明示の `companyId` 条件も維持（RLS と二重）。
- `dispatch`（`api.ts`）: 各リクエストを `withTenant` 内で実行。
- `atomic(db, fn)`: SAVEPOINT。PG は失敗した文でトランザクション全体が中断されるため、部分失敗を許容する箇所に使用。
- `serializeOn(db, key)`: `pg_advisory_xact_lock`。打刻（punch）で従業員単位に直列化し、READ COMMITTED 下の同一 requestKey 再送レースを解消。
- 同一コネクション上の並行クエリ（`Promise.all`）は廃止し逐次化。`relationJoins` プレビュー機能 + `relationLoadStrategy: "join"` を使用（pg の「client.query() already executing」警告の回避。pg 9 では失敗する）。静的テストで `Promise.all` を監視。
- 認証橋渡し: `src/lib/auth/dal.ts`（cookie の role が admin なら legacy、それ以外は `findTenantUserById`）、`login` は TALMO ユーザー優先で legacy へフォールバック。`src/lib/audit.ts` は法人ユーザーなら `audit_logs`、旧管理者・`login_failed` は `legacy.audit_logs`。

## 7. migration

| 順 | ディレクトリ | 内容 |
|---|---|---|
| 1 | `prisma/migrations/20261216000100_phase_b_postgres_baseline` | `prisma migrate diff --from-empty` で生成。表・索引・複合 FK（28）・`legacy` スキーマ |
| 2 | `prisma/migrations/20261216000200_phase_b_rls_roles` | 手書き。スキーマ・秘密表・関数・トリガー・CHECK・RLS policy・GRANT |
| 3 | `prisma/migrations/20261216000300_phase_b_batch_no_bypass` | 手書き。NOBYPASSRLS の `talmo_batch` 用ポリシー 32 件（テナント表+companies は system コンテキスト内、legacy は法人コンテキスト外）。`_prisma_migrations` と `companies` の書込権限をバッチから外す |

- 適用は `prisma migrate deploy`（`db push` は廃止）。`prisma.config.ts` はドライバアダプタを使わずネイティブ schema engine を使用（wasm 版はアダプタ経由で `name` 型のデシリアライズに失敗したため）。実行時クライアントは `@prisma/adapter-pg` + `pg@8`。
- ローカル手順:
  ```
  export DATABASE_URL=postgresql://postgres:<local-only>@127.0.0.1:55438/talmo_phaseb
  npm run db:generate
  npm run db:bootstrap      # roles.sql + prisma migrate deploy
  npm run db:seed:talmo     # 架空データ。ループバック以外は拒否
  APP_DATABASE_URL=postgresql://talmo_app:...@127.0.0.1:55438/talmo_phaseb
  ```
- `prisma migrate diff`（migrate 済み DB 対 schema.prisma）は空。`migrate status` は "up to date"。

## 8. ロールバック

- `prisma/rollback/20261216000300_phase_b_batch_no_bypass.down.sql`: バッチ用ポリシーを外す（最初に適用する）。
- `prisma/rollback/20261216000200_phase_b_rls_roles.down.sql`: RLS・関数・トリガー・GRANT・補助スキーマを除去し、ベースライン状態に戻す。
- `prisma/rollback/20261216000100_phase_b_postgres_baseline.down.sql`: 全オブジェクト削除。
- 実行後は `prisma migrate resolve --rolled-back <name>` で履歴を整合させる。
- `tests/talmo/phase-b-migration.test.ts` が、専用 DB `talmo_migration_check` で「適用 → 2番 down → 再適用 → 1番 down」を実際に実行して検証する。
- **down SQL は構造のみ**を戻す。データの退避・復旧は含まない。本番での実行前にはバックアップと復元手順（§12）が必要。

## 9. 旧データの扱い（未実行）

- 旧 SQLite の User / Employee / MonthlyDeduction / PayrollImport / PayrollRecord / PayrollSnapshot / AuditLog は **`legacy` スキーマの空表として定義しただけ**。
- **旧給与アプリのデータ移行は未実行**。移行用に次を用意した（本番では実行していない）:
  - `scripts/talmo-legacy-migrate.ts`（`npm run db:legacy:migrate`）: SQLite を Node 組込み `node:sqlite` の読み取り専用で読み（ファイルパスと期待 SHA-256 必須）、legacy 7 表へ 1 トランザクションで ID・時刻を保存したまま投入。既定 dry-run、`--apply` と確認値が必要、移行先が空でなければ停止、`talmo_batch` 以外の接続は停止、不一致は ROLLBACK。`public`（TALMO）表には触れない。
  - `scripts/talmo-verify-migration.ts`（`npm run db:legacy:verify`）: 読み取り専用の検証。1 つでも不一致なら非 0 で終了。
  - 法人 ID の付与は不要（旧データは `legacy` に隔離し、法人コンテキストの外でのみ参照）。TALMO への取り込み方針は未決。
  - 手順・証跡・切替・ロールバックは `docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md`。
- `legacy` スキーマは同一デプロイ内で `talmo_app` に付与されている。商用前に、分離するか旧ルートを削除する（§12）。

## 10. 追加した試験

| ファイル | 件数 | 内容 |
|---|---|---|
| `tests/talmo/phase-b-rls.test.ts` | 20 | `talmo_app` での生 SQL。RLS 全表、偽造 set_config、ロール権限、複合 FK、トリガー、追記専用 |
| `tests/talmo/phase-b-concurrency.test.ts` | 5 | 2 法人の一覧・詳細・更新・勤怠・給与・PDF/ZIP/振込・監査の並行実行で混在なし。打刻再送の 10 回ストレス |
| `tests/talmo/phase-b-app-paths.test.ts` | 8 | 実 route handler（cookie jar）経由で body/URL の companyId を無視 |
| `tests/talmo/phase-b-migration.test.ts` | 2 | 適用・ロールバック（0300→0200→0100）・再適用 |
| `tests/talmo/managed-bootstrap.test.ts` | — | Render 相当の管理ロール（CREATEROLE・NOBYPASSRLS・非スーパーユーザー）での計画/適用/冪等/インターロック/事後条件/既存オブジェクト拒否 |
| `tests/talmo/legacy-migration.test.ts` | — | 旧SQLite移行: dry-run・インターロック・7 表の件数・月別合計の受入基準・移行元の読み取り専用・ROLLBACK・検証コマンドの終了コード |
| `tests/talmo/phase-b-static.test.ts` | 11 | ratchet（Promise.all 禁止、legacy 分離、set_config 直接使用禁止など） |

既存 Phase A 試験（233 件）は `db.` → `admin.`（シード・直接検証用）へ機械的に置換し維持。サービス呼び出しはすべて `talmo_app`（RLS 適用）で実行する。tenant-boundary の「他法人 employeeStore」は FK 違反（P2003）を期待する形に変更。

## 11. 実行結果（ローカル DB のみ）

| 項目 | 結果 |
|---|---|
| `prisma generate` / `migrate deploy` | 成功。drift なし |
| `npx vitest run` | **20 ファイル 279 件すべて合格**（連続 3 回 + 最終再実行で安定、deprecation 警告なし）。内訳: 実給与照合 26 件、Phase A 継承 233 件、Phase B 新規 46 件 |
| `npm run lint` | エラー・警告なし |
| `npm run typecheck` | 合格 |
| `npm run build` | 合格（32 ページ） |
| ブラウザ E2E（`next start` を `talmo_app` で起動、ローカルのみ） | 390x844 22/22、1440x900 キーボード 23/23 |

## 12. 残件と外部 DB 契約前の停止点

### 未完了・残件
- 旧データ移行（SQLite → `legacy`）は未実行。
- 認証 Cookie 名は `mor_session` のまま（TALMO 名への変更は未実施）。
- PDF/ZIP の保管キー・保持期間・暗号化は未実装。
- バックアップ復元の checksum 試験、法人削除・エクスポートジョブ、10/50 法人時のコスト試算は未実施。
- `loginId` は全体一意。法人コード付きログインにするかは未決。
- `login_failed` は `legacy.audit_logs` に記録される（プラットフォーム共通ログが別途必要）。
- PDF/ZIP の生成が長いトランザクション内（上限 60 秒、接続を保持）で行われる。
- `pg` は ^8 に固定。pg 9 は要確認。
- `FORCE RLS` 未採用（§4）。
- `find_user_by_*` が passwordHash を返す点の公開範囲見直し。
- 一部のサービス読み取りは明示的な `companyId` 条件でなく RLS 述語に依存している。
- マネージド本番では専用 `talmo_migrator` を作らず、DB 管理ロール（NOBYPASSRLS）が migration 実行者・テーブル所有者になる。実 Render での動作は未検証（ローカルの同等制約ロールでのみ試験）。
- 旧データ移行・マネージド bootstrap は未実行（実行には承認と確認値が必要。`docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md`）。
- `render.yaml` の切替定義は未適用。起動ラッパーは、初回だけ移行元SQLiteとの完全照合を行い、2回目以降は読み取り専用の起動前確認（運用手順書 §7）のみで、切替後の legacy 表更新を許容する。起動前確認のために migration `20261216000400`（`app_auth.migration_history()`、talmo_batch のみ実行可）を追加した。

### 外部 DB 契約・接続の前に必ず止めて判断すること
1. 候補のマネージド PostgreSQL が **RLS、SECURITY DEFINER 関数、カスタムロール作成（BYPASSRLS 含む）、複数スキーマ**をサポートするか。
2. **migration の実行主体**（誰が `talmo_migrator` で `migrate deploy` を実行するか）と、実行前レビュー手順。
3. **バックアップ / PITR / リージョン / 保持期間**。ロールバック SQL はデータを戻さないため、復元手順の検証が前提。
4. **接続プーリング方式**。`enter_tenant` はトランザクション内設定のためトランザクションプーリングと整合するが、セッションプーリングや PgBouncer の設定は未検証。
5. **秘密情報管理**（`APP_DATABASE_URL`、`DATABASE_URL`、`SESSION_SECRET`、ロールのパスワード）。ローカル既定パスワードは流用しない。`app_private.tenant_secret` の本番での生成・ローテーション。
6. **旧データの扱い**（移行する／しない、する場合の照合手順）と、`legacy` スキーマの分離または旧ルート削除。
7. **ログイン方式**（loginId 全体一意のままか、法人コード付きか）と `login_failed` の保管先。
8. PDF/ZIP の保管・保持・暗号化方針と、長時間トランザクションの扱い。

上記が決まるまで、外部 DB への接続・migration 適用・デプロイ・実データ投入は行わない。

## 13. 曜日・時間帯別の必要人数（追加 migration `20261217000100_weekday_time_staffing_requirements`）

店舗ごとに「曜日 / 開始時刻 / 終了時刻 / 必要人数」を複数設定できる。日付ごとの臨時の上書きは対象外（曜日の設定が基本値）。

- **表**: `store_staffing_requirements`（`companyId` 必須、`(storeId, companyId)` → `stores(id, companyId)` の複合外部キー、`(storeId, weekday, startTime)` 一意、CHECK: 曜日0〜6・人数1〜99・時刻 `HH:MM`）。RLS・法人不変トリガー・`companyId` 空文字禁止・権限（talmo_app / talmo_batch に SELECT/INSERT/UPDATE/DELETE）は他のテナント表と同じ方針。
- **日またぎ**: 終了が開始以前なら翌日まで。開始=終了は24時間。
- **人数0**: 設定なしとして扱い、保存時に取り除く（DBのCHECKも0を許さない）。
- **重複の拒否**: 同一店舗の時間帯が、日またぎで翌日に食い込む分（土→日・日→月の折り返しを含む）も含めて重なると拒否する。画面（保存前に理由表示）・サービス（400、重なる2設定の曜日と時間を文面に出す）・DBトリガー `app_guard.forbid_overlapping_staffing`（SQLSTATE 23P01。店舗単位のアドバイザリロックで同時保存を直列化）の3層。隣り合う（終了=次の開始）は重複ではない。
- **権限**: 店長は担当店舗だけ、給与担当は同一法人の全店舗。法人は `loadActor` が確定した `Actor.companyId` だけを使い、body/query の `companyId` は読まない（余計なキーは読み捨て）。担当外・他法人・存在しない店舗は同じ403。保存は1店舗ぶんを丸ごと置き換え（`atomic` = SAVEPOINT。途中までの保存は残らない）、監査ログ `staffing_save` を残す。
- **API**: `GET staffing/stores`、`GET staffing/requirements?storeId=`、`POST staffing/requirements {storeId, slots[]}`（店長・給与担当のみ）。
- **不足判定**: `getStoreBoard` の `days[]` が、日の時間軸（0〜24時）を設定と勤務の境界で区間に分け、区間ごとに「必要人数」と「その区間に勤務が重なる人数（同じ人は1人）」を比べる。複数の時間帯・前日からの日またぎ勤務・翌日に続く設定を扱う。`days[].gaps` は不足の区間、`segments` は必要人数のある区間。`staffingBasis` は `weekday_time` / `legacy_store` / `none`。
- **移行互換**: `stores.requiredHeadcount` は残す。曜日・時間帯の設定が1件も無い店舗に限り、従来どおり「1日あたり」の人数で日ごとに判定する（`legacy_store`）。曜日・時間帯を保存すると、その店舗の `requiredHeadcount` は0にして従来設定を使わない（0件で保存＝必要人数なし）。
- **画面**: 店長 `/talmo/manager` と給与担当 `/talmo/payroll` の「必要人数」タブ。店長のシフト作成画面に、月間・週間・日別の切り替えと、日ごとの不足表示（文字＋記号＋オレンジ）を追加。
- **ロールバック**: `prisma/rollback/20261217000100_weekday_time_staffing_requirements.down.sql`（最初に適用する。表のデータは失われる。実行前にバックアップ）。実行後 `prisma migrate resolve --rolled-back 20261217000100_weekday_time_staffing_requirements`。`tests/talmo/phase-b-migration.test.ts` が適用→down→再適用→baseline までを実際に実行する。
- **試験**: `src/lib/talmo/staffing.test.ts`（純粋関数）、`tests/talmo/staffing.test.ts`（権限・法人分離・重複/日またぎ/0人/曜日境界・DBトリガー・RLS・同時保存・不足判定）。

### UI 方針（白基調）

背景・カード・タブ・表見出しは白。淡灰色の面は使わず、区切りは余白を優先し、必要な線だけ中濃度グレー（`#8C8C8C`）。主色は深緑 `#245C47`、補助色は必要な箇所だけオレンジ `#C85A32`（不足・警告）、本文は黒 `#191919`。ネイビー・青紫・グラデーション・影（発光）・大きな角丸は使わない。配色は `src/app/globals.css` のトークンに集約し、モーダル・ナビ・シフト表示・入力欄・ボタンが同じ値を参照する。製品名は TALMO に統一（旧「THE MOR」は製品名として表示しない。給与明細PDFの会社名は顧客データなので変更しない）。

## 14. 本人情報・振込口座・年末調整基礎情報（`employee_private_profiles`）

- **表**: migration `20261217000300_employee_private_profile`（down: `prisma/rollback/20261217000300_employee_private_profile.down.sql`）。`companyId` 必須・空文字不可・変更不可、`employeeId` 変更不可・一意、`(employeeId, companyId)` → `employees(id, companyId)` の複合外部キー、`version` は更新ごとにちょうど +1（DB が強制）。内容は `encryptedPayload`（AES-256-GCM）だけで、検索用の平文列はない。平文で持つのは入力完了状況の bitset `completeness` のみ。
- **RLS（talmo_app）**: SELECT = 同法人かつ（本人 または 給与担当）、INSERT/UPDATE = 本人だけ、DELETE 権限なし。店長・他の従業員・別法人は 0 行。`talmo_batch` には権限もポリシーもない。判定に使う利用者は `app.user_id` を直接信用せず、`app_auth.current_user_id()` が返す検証済みの値だけを使う。`enter_tenant` だけが、DB内の秘密鍵で法人IDと利用者IDの両方に結び付けた証明 `app.user_proof` を設定し（`user_proof()` は誰にも EXECUTE 不可、`current_user_id()` は `talmo_app` のみ、いずれも SECURITY DEFINER・`search_path` 固定・PUBLIC 不可）、`current_user_id()` は法人コンテキスト検証済み・証明一致・同法人の有効な利用者のときだけ値を返す。よって `set_config('app.user_id', 他人)` は NULL（0行・書込不可）になる。`enter_tenant_system` は利用者なし（`app.user_id`/`app.user_proof` を空にする）で、同一トランザクション内の利用者切替・利用者コンテキスト後の system 入場は拒否する。アプリ層（`services/privateProfile.ts`）の権限判定が一次、RLS は多層防御。残る限界: 接続を奪われた攻撃者が**別トランザクションで** `enter_tenant(法人, 他人の利用者ID)` を直接呼ぶことは、アプリ自体が正当な呼び出し元であるため DB だけでは防げない（`talmo_app` の認証情報の保護・利用者IDの推測困難性・監査に依存）。
- **暗号化**（`src/lib/talmo/pii.ts`）: 鍵は環境変数 `TALMO_PII_ENCRYPTION_KEY_V<n>`（32 byte の base64）。現行版は `TALMO_PII_CURRENT_KEY_VERSION`（既定 1）。更新ごとにランダム 12 byte nonce、AAD は `companyId・employeeId・keyVersion`。鍵の欠損・不正は 503（fail closed）。更新すると現行鍵で再暗号化される（ローテーション）。**旧版の鍵は、その版の行が無くなるまで残すこと。鍵を失うと復号できない（バックアップ必須）。**
- **API**（`/api/talmo/...`）: `GET|POST employee/private-profile`、`GET payroll/private-profiles`、`POST payroll/private-profiles/export`（口座なし）、`POST payroll/private-profiles/export-with-bank`（確認値必須・別の監査操作名）。入力は Zod strict（マイナンバー等の未知キーは 400）。応答に完全な口座番号は含まない（末尾 4 桁と登録済みだけ）。
- **共通の防御**: POST の同一オリジン確認（`csrf.ts`）、個人情報 API の利用者別レート制限（`rateLimit.ts`。メモリ内）、API 応答の `Cache-Control: no-store, private` と `nosniff`、`next.config.ts` のセキュリティヘッダー（CSP・frame-ancestors・Referrer-Policy・Permissions-Policy、HSTS は本番のみ）。
- **移行**: 既存の平文 `employees.bankInfo` / `address` は移行しない（別途、明示承認とバックアップの後）。
- **対象外**: マイナンバー、扶養家族、控除証明書、法定帳票、e-Tax/eLTAX。

## 15. 給与の振込先の一本化（確定版の暗号化スナップショット `payroll_line_bank_snapshots`）

- **原本は1つ**: 給与の振込先は、本人がスマホで登録した暗号化口座（`employee_private_profiles`）だけ。`Employee.bankInfo`（平文の手入力）は新しい給与経路では読まない・書かない（旧デモ・移行互換のために列は残る）。
- **計算（下書き）**: 支払いのある人ごとに、同法人・本人の暗号化口座を復号し、口座情報（金融機関・支店・種別・番号・名義）がそろっているか検証する。未登録・不完全は要確認 `bank_missing`、復号できない行は `bank_unreadable`（どちらも確定をblocking。下書きの画面にフラグで表示）。明細には口座そのものを持たず、根拠にした口座の版 `bankProfileVersion`（非機微）だけを持つ。暗号鍵が無い場合は 503（fail closed。下書きも作らない）。
- **確定**: 同じ版の同時確定を `serializeOn` で直列化し、確定の時点の口座を再度復号して、明細ごとに `payroll_line_bank_snapshots` へ暗号化して保存する（AAD = `companyId・employeeId・runLineId・keyVersion`、用途名つき。本人情報の暗号文とは相互に復号できない）。下書きの計算後に本人が口座を変えると（`bankProfileVersion` が変わる）409で再計算を求める。確定後に本人が口座を変えても確定版は変わらず、次の訂正版は新しい口座を使う。
- **表 `payroll_line_bank_snapshots`**: migration `20261217000400_payroll_bank_snapshot`（down: `prisma/rollback/20261217000400_payroll_bank_snapshot.down.sql`）。`(runLineId, companyId, runId, employeeId)` → `payroll_run_lines` の複合FK、`(employeeId, companyId)` → `employees` の複合FK、1明細1件、暗号文の形式CHECK、`companyId` 不変。UPDATE はトリガーで拒否、アプリに UPDATE/DELETE 権限なし。RLS（talmo_app）は同法人の給与担当だけが SELECT/INSERT（店長・従業員は本人でも0行）。`talmo_batch` には権限もポリシーもない。追加できるのは新方式の下書きの版だけ。
- **保存方式 `payroll_runs.bankSnapshotVersion`**: 0 = 旧方式（確定時点の `Employee.bankInfo` の写しを `PayrollRunLine.bankInfo` へ。既存の確定版の読み取り互換だけ）/ 1 = 暗号化スナップショット（新規の版は常に1）。DBが 0→1（下書きのみ）以外の変更を拒否し、1の版の明細は平文の `bankInfo` を保存できず、振込対象の明細すべてにスナップショットがなければ確定できず、0の版は確定できない。旧方式の下書きは再計算で新方式へ切り替わる。
- **振込一覧**: 画面は口座番号を末尾4桁にマスク（完全な番号・名義・コードは返さない）、CSVは給与担当のみで完全な口座番号を含む（新方式の版は金融機関コード〜口座名義カナの列、旧方式の版は従来の「振込先」1列）。全セルをCSV数式注入対策つきで引用。復号は出力の都度だけ。スナップショットが欠損・復号不能・鍵なしの場合は出力しない（fail closed。本人の現在の口座では代用しない）。API は `no-store, private`、利用者別レート制限、出力記録・監査ログは件数・合計・ハッシュのみ。
- **運用上の注意**: 実運用DBへの migration 適用は別途の承認・バックアップの後。旧版の暗号鍵は、その版の行（本人情報・スナップショット）が無くなるまで残すこと。ロールバックすると新方式の版の振込先は失われる。


## 追補: 招待・再設定・通知
`docs/TALMO_ACCOUNT_NOTIFICATIONS.md` を参照(migration 20261217000500 / 20261217000600)。

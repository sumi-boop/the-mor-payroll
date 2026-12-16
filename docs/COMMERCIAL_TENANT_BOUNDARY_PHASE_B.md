# TALMO 商用共用基盤 Phase B: PostgreSQL / RLS / 法人境界

対象ブランチ: `claude/talmo-tenant-phase-b-20261216`
前提文書: `docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_A.md`、TALMO_01_商用共用基盤実装仕様_R2_20261216

## 0. 状態の要約

- **このブランチは PostgreSQL 専用の候補**である。SQLite 互換は残していない。
- 実行・検証したのは **ローカル使い捨て PostgreSQL 17.11（Docker `talmo-phaseb-pg-20261216`、127.0.0.1:55438）だけ**。外部 DB・クラウド・デプロイ・push・本番/顧客データには触れていない。本変更はローカル候補であり、外部への push・deploy は行っていない。
- **旧給与アプリ（SQLite）のデータ移行は未実行**である。旧表は `legacy` スキーマに隔離しただけで、データは1行も移していない（§9）。
- 実給与 fixture（`tests/fixtures/`）・金額・匿名キーは変更していない（`git status tests/fixtures` はクリーン）。実給与照合 26 件はそのまま通る。
- `render.yaml` / `DEPLOY.md` は両方とも停止用プレースホルダーへ置換済みで、誤デプロイ設定は削除した。

## 1. スキーマ構成

| スキーマ | 内容 |
|---|---|
| `public` | `companies`（法人マスタ）と TALMO の法人所有表 24 表 |
| `legacy` | LegacyUser / LegacyEmployee / LegacyAuditLog / MonthlyDeduction / PayrollImport / PayrollRecord / PayrollSnapshot。`companyId` を持たない旧単一テナント表。TALMO 表とは混在させない |
| `app_private` | テナント証明用の秘密値 `tenant_secret`（talmo_app からは読めない） |
| `app_auth` | `enter_tenant` 等のセッション設定・検証関数 |
| `app_guard` | 整合性トリガー関数 |

Prisma モデル（Company + 法人所有 24）: Company, User, Employee, Store, StoreManager, EmployeeStore, FixedShift, ShiftPeriod, ShiftPreference, ShiftAssignment, ShiftPublication, ShiftChangeLog, TimeEvent, AttendanceCorrection, AttendanceClose, AttendanceRecord, PayTerm, PayRule, HolidayDate, MonthlyOvertimeInput, DeductionDecision, PayrollRun, PayrollRunLine, PayrollOutput, AuditLog。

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
- `enter_tenant_system(company)`（ユーザー無し）は `talmo_batch` のみ。
- `find_user_by_login` / `find_user_by_id`（SECURITY DEFINER）は、ログイン・セッション復元のために RLS を迂回する唯一の読み取り経路。passwordHash を返すため公開範囲を限定している（§12）。
- **`FORCE ROW LEVEL SECURITY` は採用していない**。SECURITY DEFINER 関数の所有者（migrator）が RLS を通る必要があるため。代わりにアプリロールを「テーブル所有者ではない」ことで RLS 対象にしている。

## 5. ロール設計

| ロール | 属性 | 用途 |
|---|---|---|
| `talmo_app` | NOSUPERUSER / NOBYPASSRLS / テーブル非所有 | アプリ通常ロール。DML のみ。TRUNCATE / DDL 不可。`audit_logs`・`payroll_outputs` は SELECT, INSERT のみ（追記専用）。users / employees / stores の DELETE 不可。`companies` は SELECT のみ |
| `talmo_batch` | BYPASSRLS | バッチ・運用用（`enter_tenant_system` を実行可） |
| migration/test ロール | ローカルは `postgres` | DDL・migration・テストのシード。本番では専用 `talmo_migrator` を想定（ローカル未検証） |

- ロールは `prisma/ops/roles.sql`（冪等）で作成する。**migration は存在確認のみで CREATE ROLE しない**。SQL にパスワードは含めない。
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

- `prisma/rollback/20261216000200_phase_b_rls_roles.down.sql`: RLS・関数・トリガー・GRANT・補助スキーマを除去し、ベースライン状態に戻す。
- `prisma/rollback/20261216000100_phase_b_postgres_baseline.down.sql`: 全オブジェクト削除。
- 実行後は `prisma migrate resolve --rolled-back <name>` で履歴を整合させる。
- `tests/talmo/phase-b-migration.test.ts` が、専用 DB `talmo_migration_check` で「適用 → 2番 down → 再適用 → 1番 down」を実際に実行して検証する。
- **down SQL は構造のみ**を戻す。データの退避・復旧は含まない。本番での実行前にはバックアップと復元手順（§12）が必要。

## 9. 旧データの扱い（未実行）

- 旧 SQLite の User / Employee / MonthlyDeduction / PayrollImport / PayrollRecord / PayrollSnapshot / AuditLog は **`legacy` スキーマの空表として定義しただけ**。
- **旧給与アプリのデータ移行は未実行**。移行する場合は別途、(1) 取込スクリプト、(2) 件数・金額チェックサム照合、(3) 法人 ID の付与方針（旧データは単一法人前提）、(4) 切替手順が必要。
- `legacy` スキーマは同一デプロイ内で `talmo_app` に付与されている。商用前に、分離するか旧ルートを削除する（§12）。

## 10. 追加した試験

| ファイル | 件数 | 内容 |
|---|---|---|
| `tests/talmo/phase-b-rls.test.ts` | 20 | `talmo_app` での生 SQL。RLS 全表、偽造 set_config、ロール権限、複合 FK、トリガー、追記専用 |
| `tests/talmo/phase-b-concurrency.test.ts` | 5 | 2 法人の一覧・詳細・更新・勤怠・給与・PDF/ZIP/振込・監査の並行実行で混在なし。打刻再送の 10 回ストレス |
| `tests/talmo/phase-b-app-paths.test.ts` | 8 | 実 route handler（cookie jar）経由で body/URL の companyId を無視 |
| `tests/talmo/phase-b-migration.test.ts` | 2 | 適用・ロールバック・再適用 |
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
- 本番用 migration ロール（`talmo_migrator`）はローカル未検証。
- `render.yaml` / `DEPLOY.md` は停止用プレースホルダーであり、契約決裁後に PostgreSQL 版を新規作成する。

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

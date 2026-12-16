# TALMO 商用共用基盤 Phase A: 法人境界の強化(ローカル・SQLite)

- 仕様: 「01・Claude Code向け｜TALMO 商用共用基盤実装仕様 R2」(2026-12-16)の Phase A
- 範囲: 既存SQLiteのまま、アプリ層と最小のスキーマ変更で法人境界を強化する。外部サービス・デプロイ・push・課金・本番データ操作は行っていない
- **検証状況: 2026年12月16日に00-Tが独立再実行し、15ファイル233件、lint、typecheck、buildがすべて合格**。既存209件と実給与2期間の再現26件を維持し、新規法人境界24件が合格した

## 1. 変更内容

### 1.1 スキーマ(`prisma/schema.prisma`)

| 変更 | 内容 | 互換性 |
| --- | --- | --- |
| `AuditLog.companyId`(任意) + `Company.auditLogs` | 監査ログに操作法人を持たせる。索引 `(companyId, createdAt)` `(companyId, action)` | 旧単一テナント側の記録は `null` のまま。旧画面は `companyId = null` だけを見る |
| `Employee.employeeNumber` の `@unique` を廃止し `@@unique([companyId, employeeNumber])` | 従業員番号を法人内一意にする | 下記「NULL法人の扱い」を参照 |
| `Employee` に索引 `(companyId, status)` | 在籍者一覧・給与計算の先頭条件が法人になる | 追加のみ |
| `User.loginId` | 変更なし(全体一意を維持) | 判断は §3 |

追加のみ・既存データを書き換えない変更で、既存の `prisma db push` 運用のまま反映できる。

**NULL法人の扱い**: SQLiteの一意制約は `NULL` を重複とみなさない。旧給与アプリの従業員(`companyId = null`)はDB制約では従業員番号の重複を止められなくなるため、旧API(`POST /api/employees`、`PATCH /api/employees/[id]`)がアプリ側で重複を確認し、409を返す。TALMOの従業員(法人あり)はDB制約で守られる。

### 1.2 法人条件付きアクセス層(`src/lib/talmo/tenant.ts`)

- `tenantDb(db, actorOrTenantContext)`: `Actor` か `TenantContext`(`{ companyId }`)を必須とし、法人IDが空・null・未指定なら403で作れない
- 全メソッドが `companyId` を条件に内蔵し、呼び出し側は任意の `where` を渡せない(法人条件を外す・上書きする経路がない)
- 提供: 従業員(取得・氏名引き当て・給与対象一覧)、店舗、シフト期間、勤怠修正申請、給与Run(明細つき・帳票用・一覧・最新確定版)、確定明細(本人限定の指定可)、監査ログ(一覧・件数)、`assertEmployeeInStore`
- 以下のサービスの法人またぎ得る読取を repository 経由に置換: `shift.ts`(期間取得・変更履歴の氏名・店長の店舗一覧)、`payroll.ts`(従業員取得・控除設定一覧・計算対象・Run取得/一覧/確定)、`outputs.ts`(帳票用Run・明細PDF)、`attendance.ts`(修正申請の取得・氏名引き当て)

### 1.3 `assertEmployeeInStore` / `auditLog`(`src/lib/talmo/authz.ts`)

- `assertEmployeeInStore(db, companyId, employeeId, storeId)`: **companyId 必須**。従業員・店舗・所属リンクのすべてが同じ法人でなければ403(存在有無を悟らせない同一メッセージ)。DB上に法人をまたぐ所属リンクが紛れ込んでも通らない。呼び出し側(`shift.saveAssignment`)を修正済み
- `auditLog(db, actor, ...)`: `actor.companyId` を必須とし、`AuditLog.companyId` に記録する。法人が無ければ書き込まない

### 1.4 旧アプリ(admin)側の境界

調査で、旧admin API・画面が従業員・監査ログを法人で絞っておらず、旧管理者がTALMO法人の従業員(口座情報を含む)を一覧・参照・更新できる状態だったため、`src/lib/auth/legacyScope.ts` の `LEGACY_SCOPE = { companyId: null }` で旧側の範囲を限定した。

- API: `employees`(一覧・登録・詳細・更新)、`import/preview`(氏名照合)、`import/commit`(新規従業員)、`deductions/income-tax-estimate`、`salaried-payroll`
- 画面: ダッシュボード、控除、正社員給与、振込一覧、従業員一覧、履歴(監査ログ)
- `recordAuditLog`(旧・認証系の共通入口)は、呼び出し側の指定ではなく**操作者のDB上の所属法人**から `companyId` を決める。TALMO利用者のログイン・パスワード変更の記録は、その法人の監査ログにだけ入り、旧画面の履歴に出ない
- 旧給与明細(`PayrollRecord` など)はTALMOが書き込まないため、旧従業員経由でのみ到達する。今回は変更していない

### 1.5 試験(`tests/talmo/tenant-boundary.test.ts`、既存の2法人fixture)

法人Aの全役割から法人BのIDを指定しても、一覧・件数・詳細・更新・給与・帳票・監査で法人Bを取得・変更できないことを検証する。

- 一覧・件数・合計・検索候補、ID指定の詳細(存在しないIDと別法人IDでエラー文が同一)、更新(値・件数が変わらない)、`assertEmployeeInStore`、給与Run・PDF・ZIP・振込一覧・振込CSV(失敗時に出力記録を作らない)、2法人の確定版の分離
- 監査ログ: TALMOの記録は必ず法人を持つ、法人間で混ざらない、越境の失敗は監査に残らない、旧(法人なし)の記録は法人監査に混ざらない
- repository が法人IDなしで作れないこと、サービス層に repository を通さない従業員・給与Run・監査の読取を増やさないこと(ratchet。許可は2箇所のみ)
- 従業員番号は別法人なら重複可・同一法人内は不可、`loginId` は全体一意のまま
- 旧admin APIとTALMO APIの境界: 旧 `route.ts` が全て `requireApiAdmin`、TALMO APIは `loadActor` でDBから範囲を引き `requireApiAdmin` を使わない、TALMOサービスは旧DB接続・旧認証を使わない、旧の従業員・監査参照が `LEGACY_SCOPE` を使う、法人なしの利用者はTALMO APIに入れない
- `tests/global-setup.ts` から `--skip-generate` を外した(スキーマ変更後に古い生成済みクライアントで試験が走らないようにするため)

既存の実給与照合fixture(`tests/fixtures/real-payroll-2026-10-11/`)と、その金額・匿名キーは変更していない。

## 2. 設計判断

1. **全テナント所有テーブルへの `companyId` 直接付与は Phase B に送った。** 仕様 §3 は約25テーブルへの必須 `companyId` を求めるが、全作成経路・fixture・移行を同時に変えると既存209件の回帰を壊す危険が高く、今回は実行確認もできない。Phase Aでは、(a)監査ログ(要求済み)、(b)従業員番号の一意制約、(c)全読取を法人条件付き経路へ集約、の3点で境界を作った。§4 に付与対象と導出経路を表にした。
2. **旧単一テナントとの互換**: `companyId` は `AuditLog` / `Employee` とも任意(null可)。旧データ・旧APIは書き換えなしで動き、旧側は `LEGACY_SCOPE` で範囲を限定する。
3. **repository は任意の `where` を受け付けない固定の問い合わせ集**にした。汎用のラッパーは、呼び出し側が法人条件を落とす余地を残すため。必要な問い合わせが増えるたびにメソッドを足す運用とし、サービス層の raw 読取は ratchet 試験で増えないようにした。

## 3. loginId を全体一意のまま維持する判断

- 現在のログイン画面は「ログインID+パスワード」だけで、**法人を入力させない**。`companyId + loginId` の法人内一意にすると、同じログインIDで複数法人が存在でき、ログイン時に法人を決められない
- 法人内一意に変えるには、ログインURL・法人コード入力・サブドメインなどのUI/認証方式の決定が前提。仕様 §3 も「UIとログイン方式込みで決定」としている
- Phase Aでは全体一意を維持する(試験で固定)。副作用: 法人Aが使ったログインIDを法人Bは使えず、既存IDの有無が推測できる。ログイン失敗の文言は法人・ID存在を区別しない現行方式を維持する
- **Phase Bの判断事項**: 法人コード付きログインを導入するなら `@@unique([companyId, loginId])` へ移行し、セッション・ログイン処理・エラー文言を同時に変更する

## 4. テーブル別 `companyId` 一覧(現状と Phase B の目標)

「直接」= 列を持つ。「経由」= 親を辿って限定している(Phase B で直接付与)。

| テーブル | 現状 | 法人限定の経路 | Phase B |
| --- | --- | --- | --- |
| Company | - | - | - |
| User | 直接(null可) | `loadActor` が DB から取得 | 必須化(旧adminの隔離後) |
| Employee | 直接(null可) | `tenantDb.employees` | 必須化。番号は法人内一意(済) |
| Store | 直接(必須) | `tenantDb.stores` | - |
| PayRule / HolidayDate / PayrollRun | 直接(必須) | `companyId` 条件 | - |
| AuditLog | 直接(null可。**今回追加**) | `tenantDb.auditLogs` | TALMO側を必須化 |
| StoreManager | 経由(Store) | `loadActor` が店舗の法人を照合 | 直接付与 |
| EmployeeStore / FixedShift | 経由(Employee・Store) | `assertEmployeeInStore` が法人を照合 | 直接付与 |
| ShiftPeriod | 経由(Store) | `tenantDb.shiftPeriods` | 直接付与 |
| ShiftPreference / ShiftAssignment / ShiftPublication / ShiftChangeLog | 経由(ShiftPeriod) | 期間の取得で限定 | 直接付与 |
| TimeEvent / AttendanceCorrection / AttendanceClose / AttendanceRecord | 経由(Store) | 店舗・本人で限定、`tenantDb.attendanceCorrections` | 直接付与 |
| PayTerm / MonthlyOvertimeInput / DeductionDecision | 経由(Employee) | `employees.get` で従業員を確認してから書込 | 直接付与 |
| PayrollRunLine / PayrollOutput | 経由(PayrollRun) | `tenantDb.payrollRuns` / `payrollRunLines` | 直接付与 |
| 旧: MonthlyDeduction / PayrollImport / PayrollRecord / PayrollSnapshot | 経由(旧従業員・旧管理者) | `LEGACY_SCOPE` + `requireApiAdmin` | 別schema・別DB・アーカイブへ隔離 |

## 5. 反映・ロールバック

- **反映(ローカル)**: `npm run db:generate` のあと `npm run db:push`(開発DB)。試験は `tests/global-setup.ts` が試験DB(`prisma/test.db`)を毎回作り直して反映する。開発DB(`prisma/dev.db`)には触れていない
- **既存DBの `audit_logs` の後追い補完(任意・未実行)**: 既存の監査ログに法人を付けるなら、利用者の所属法人から補う(旧管理者の記録は null のまま)
  `UPDATE audit_logs SET companyId = (SELECT companyId FROM users WHERE users.id = audit_logs.userId) WHERE companyId IS NULL AND userId IS NOT NULL;`
- **ロールバック**: 本変更を取り消す(スキーマ・コードを元に戻す)。`db push` で `AuditLog.companyId` 列が削除されるため、追記済みの法人情報は失われる。従業員番号は旧の全体一意に戻るため、法人をまたいで同じ番号を登録済みなら先に解消が必要

## 6. 残件(Phase A で未対応)

1. 約20テーブルへの `companyId` 直接付与と、親子の法人不一致をDBが拒否する制約(§4)
2. `User` / `Employee` の `companyId` 必須化(旧adminデータの隔離が前提)
3. 勤怠・打刻・シフト系の raw 読取(`punch.ts`、`shift.ts` の一部、`attendance.ts` の `computeStoreDays` ほか)は、店長の担当店舗・本人の所属店舗(いずれも法人で絞り込み済み)経由で限定している。repository への集約と、これらを対象にした ratchet 拡張は Phase B
4. 並行した2法人の確定・PDF生成の混在試験、法人削除ジョブ、バックアップ復旧後のchecksum一致(仕様 §8)
5. 認証Cookie名のTALMO化、PDF・ZIPの保存キー・保存期限・暗号化(仕様 §4・§6)
6. 10社・50社の月額直接原価試算(仕様 §9)
7. 旧給与アプリのデータ(`companyId = null`)の別schema・別DB・アーカイブへの隔離
8. ログイン失敗(`login_failed`)の記録は操作者が確定しないため `companyId = null` のまま(法人の監査ログには出ない)。`detail` にログインIDが入る点と合わせ、法人コード付きログイン導入時(§3)に扱いを決める

## 7. Phase B への前提

1. Prismaの datasource を PostgreSQL に切り替える差分と、ローカル使い捨て PostgreSQL での migration・seed・全試験(外部DBは使わない)
2. §4 の直接付与を、**nullable追加 → バックフィル → 必須化**の順に migration 化する。バックフィルは親の `companyId` から機械的に決まる
3. `(companyId, ...)` 先頭の複合索引と、`companyId` を含む一意制約(給与期間・従業員番号は対応済み)
4. RLS(`company_id` 一致の強制)と、アプリ接続・バッチ/移行接続の DB ロール分離。SQLite の NULL 非重複の制約問題は PostgreSQL でも `NULL` 扱いが同じなので、旧データ隔離後に `NOT NULL` 化する
5. `loginId` の法人内一意化の可否(§3)の決裁
6. 実行手順: 本書「検証手順」を CI 化し、ratchet 試験を全テーブルへ広げる

## 8. 検証結果

| コマンド | 2026年12月16日結果 |
| --- | --- |
| `npm run db:generate` | 成功 |
| `npm test` | 15ファイル・233件合格 |
| `npm run lint` | 成功 |
| `npm run typecheck` | 成功 |
| `npm run build` | 成功・32ページ生成 |

確認してほしい点:

- 既存209件と実給与2期間の再現26件は従来どおり合格した(`tests/integration/real-payroll-2026-10-11.test.ts`)
- 新規 `tenant-boundary.test.ts` 24件も合格した。ratchet 試験は、サービス層に raw の従業員・給与Run・監査の読取を増やすと失敗する(増やすなら repository にメソッドを追加する)

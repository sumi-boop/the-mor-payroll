# 実給与2期間(2026年10月分・11月分)匿名化資料

照合パック `TALMO_給与照合_2026-10_2026-11`(2026-12-15受領)から、匿名化済みCSVだけを複製したもの。
試験: `tests/integration/real-payroll-2026-10-11.test.ts`

- 氏名は全資料共通の匿名キー(`E001`〜`E009`)。個人名・住所・銀行名・支店・口座番号・口座名義・メール・マイナンバーは含まない
- 原本値は変更しない。値を変えて試験を通すことは禁止(SHA-256で改変を検知する)
- `/evidence/` はgit管理外のため、資料は `tests/fixtures/` に固定した

## ファイル

| ファイル | 内容 | SHA-256 |
|---|---|---|
| `source/2026-10_airshift_estimate_anonymized.csv` | AIRシフト概算人件費 10月(匿名化) | `3662de0ab3e8d3c42780f190c9565391db08ac6d95d7b9aa5e38b41c2a904353` |
| `source/2026-11_airshift_estimate_anonymized.csv` | AIRシフト概算人件費 11月(匿名化) | `4efdb3830c60150be5b356691309d0c85f3cf62b26c7f19784c42bcd299f8f08` |
| `source/confirmed_payroll_ui_anonymized.csv` | 本番 給与画面・控除画面の確定値(読み取り専用で匿名転記) | `85d00cb5dfafbf15434cae9857ff816226a7670b8c681c65ecfe7e80f665e35b` |
| `source/airshift_baseline_summary.csv` | AIRシフト期間集計 | `f4f18e0c8126678db273dd72e3be39e7a656cb35ed14b4b8a81f300e02010fef` |
| `source/period_reconciliation_status.csv` | 期間別 確定値・振込一覧(人数・合計)・未解決件数 | `281afe6c3a3aac6fdc9414d2c7965a3b35852279a1cf6b19e7b8ac6c0ec1e5ef` |
| `2026-10_airshift_import.csv` | 取込用。上記10月の見出し先頭セル `employee_key` を `氏名` に置換しただけ(値は同一) | `ff359baa4e23e4173ac750b318e79cd418a3f93841521dc4e8074138c942d289` |
| `2026-11_airshift_import.csv` | 取込用。同上(11月) | `938b87ebd30f2ad3a8c2cfd519549d0c7ef3fb04dc2a4021a992f6c7daf3e676` |

照合パック記載の原本(匿名化前)SHA-256(参考・原本はリポジトリに持ち込まない):

- AIRシフト10月原本: `a72dec0a9fb85426934c300097c93260b5100e741ab968f9c4da22666b8083e0`
- AIRシフト11月原本: `94ea3d5ac19d251274fabeb41f727978a829cf7e98f6b7c65dfe2e9f982d5860`
- 画面提供証跡 10月: `e0591f41e9c846df9da9bb3c3c60433175b8bb6a11f74d5faf22d05f99135c05`
- 画面提供証跡 11月: `c5699a6159dfb60d90df9b01b56d61a08b7c115dd146076216f65d46a6538ebe`

## 資料の限界

- 振込一覧は人数・合計のみ(`period_reconciliation_status.csv`)。個人別の振込額は差引支給額と同額である前提(振込一覧の画面仕様)
- AIRシフトCSVは月次集計で、日別打刻・法定休日時間・控除を含まない
- 支給日・従業員の保険加入設定は資料にない(試験ではE001を控除実績から推定し、試験内に明記)

## 原本事実の追補(2026-12-15 オーナー確認)

- 11月E009は雇用保険に**実際は加入していない**。本番従業員マスタで雇用保険の加入マークを誤って付けただけ
- したがってE009の雇用保険料0円は正しく、給与額・控除額・差引支給額の入力漏れではない。警告(`employment_insurance_member_but_premium_missing`)の原因はマスタの加入フラグ誤設定
- 資料の値・警告名は原本のまま変更しない(SHA-256も不変)。解釈だけを訂正し、試験では本番マスタの誤加入マークを再現したうえで、R2が検知して確定を止めることを確認する

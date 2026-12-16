# デプロイ手順（停止中）

**このブランチ（TALMO Phase B）では、デプロイ手順を提供しません。**

- 外部DBの契約前のため、デプロイは停止しています。
- PostgreSQL版のデプロイ構成・手順は未決定です。
- 旧SQLite版の手順は削除しました。実行しないでください。
- `render.yaml` は既存サービス `the-mor-payroll` をPostgreSQL版へ切り替える定義です。**適用・デプロイは承認後に人だけが行います。** 手順は [docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md](docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md) §7。

外部DB契約前の決裁項目は [docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md](docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_B.md) の §12 を参照してください。決裁後に、この文書を作り直します。

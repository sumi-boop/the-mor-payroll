-- TALMO DBロールの接続数・タイムアウトの上限(DB管理者が実行する。冪等・パスワードなし)
-- 目的: アプリ側の設定(DB_POOL_MAX・DB_*_TIMEOUT_MS)が誤っても、乗っ取られても、DB側で接続の使い過ぎ・長い文・ロック保持・放置トランザクションを止める「最後の枠」。
-- アプリ側の既定(src/lib/config/dbConfig.ts)より少しだけ緩い値にして、通常はアプリ側の制限が先に働くようにしている。
-- 容量の目安: web(プール10)×台数 + worker(4)×台数 + 余裕。台数を増やすときは talmo_app の CONNECTION LIMIT も見直す(docs/TALMO_DB_ACCESS_HARDENING_RUNBOOK.md §4)。
-- 実行: psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -f prisma/ops/role-limits.sql   (本番で実行する前に、ステージングで事前確認すること)
-- 戻す: prisma/rollback/role-limits.down.sql

ALTER ROLE talmo_app CONNECTION LIMIT 40;
ALTER ROLE talmo_app SET statement_timeout = '90s';
ALTER ROLE talmo_app SET lock_timeout = '10s';
ALTER ROLE talmo_app SET idle_in_transaction_session_timeout = '120s';

-- バッチ・移行: 一回限りの長い文を許すが、無制限にはしない
ALTER ROLE talmo_batch CONNECTION LIMIT 8;
ALTER ROLE talmo_batch SET statement_timeout = '15min';
ALTER ROLE talmo_batch SET lock_timeout = '30s';
ALTER ROLE talmo_batch SET idle_in_transaction_session_timeout = '5min';

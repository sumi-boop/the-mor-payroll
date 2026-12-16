-- TALMO DBロールの作成(DB管理者が一度だけ実行する。パスワードはここに書かない)
-- 実行: scripts/talmo-db-bootstrap.ts(ローカル使い捨てDBのみ)。マネージド本番は scripts/talmo-managed-bootstrap.ts(同等のロール定義を使う)。
--
--  talmo_app     : アプリの通常接続。RLSが必ず効く(BYPASSRLSなし・スーパーユーザーでない・テーブル所有者でない)。DDL/TRUNCATE不可。
--  talmo_batch   : バッチ・一回限りの旧データ移行・法人単位の削除/エクスポート。NOBYPASSRLS
--                  (マネージドPostgreSQLの管理ロールは BYPASSRLS を付与できないため)。
--                  テナント表は app_auth.enter_tenant_system(検証済みコンテキスト)の中でだけ、旧(legacy)表はコンテキストの外でだけ
--                  読み書きできる(migration 20261216000300)。アプリのリクエスト処理では使わない。
--  マイグレーション実行ロール(マネージド本番ではDB管理ロール)はテーブル所有者となり、RLSの対象外(所有者の既定)。
--  アプリ通常接続には絶対に使わない。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'talmo_app') THEN
    CREATE ROLE talmo_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'talmo_batch') THEN
    CREATE ROLE talmo_batch NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
  END IF;
END $$;

-- 以前のローカルDBで BYPASSRLS 付きで作られた既存ロールも、同じ属性へ揃える(冪等)
ALTER ROLE talmo_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE talmo_batch NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

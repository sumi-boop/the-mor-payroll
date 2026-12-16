-- TALMO DBロールの作成(DB管理者が一度だけ実行する。パスワードはここに書かない)
-- 実行: scripts/talmo-db-bootstrap.ts(ローカル使い捨てDBのみ)。本番相当では DB管理者が同等のSQLを手順書どおりに実行する。
--
--  talmo_app     : アプリの通常接続。RLSが必ず効く(BYPASSRLSなし・スーパーユーザーでない・テーブル所有者でない)。DDL/TRUNCATE不可。
--  talmo_batch   : バッチ・移行・バックアップ・法人単位の削除/エクスポート。BYPASSRLS。アプリのリクエスト処理では使わない。
--  マイグレーション実行ロール(本番相当では専用の talmo_migrator を作る。ローカルの試験はDB管理者ロールで代用)は
--  テーブル所有者となり、RLSの対象外(所有者の既定)。アプリ通常接続には絶対に使わない。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'talmo_app') THEN
    CREATE ROLE talmo_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'talmo_batch') THEN
    CREATE ROLE talmo_batch NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS INHERIT;
  END IF;
END $$;

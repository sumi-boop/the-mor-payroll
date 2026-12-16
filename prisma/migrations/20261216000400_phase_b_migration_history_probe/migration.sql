-- TALMO 商用共用基盤 Phase B: migration履歴の読み取り専用プローブ(起動ラッパーの再起動時確認用)
--
-- talmo_batch は _prisma_migrations に直接触れない(0300で権限を外した)。一方、起動ラッパーは実行時に管理ロールを使えないため、
-- 「migration履歴がリポジトリと一致するか」を talmo_batch から確認できる必要がある。
-- 表の権限は付けず、読み取り専用・列を限定した SECURITY DEFINER 関数だけを talmo_batch に公開する(アプリ通常ロールには付与しない)。
CREATE FUNCTION app_auth.migration_history()
RETURNS TABLE (migration_name text, checksum text, finished boolean, rolled_back boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$ SELECT m.migration_name::text, m.checksum::text, m.finished_at IS NOT NULL, m.rolled_back_at IS NOT NULL FROM public._prisma_migrations m $$;
REVOKE ALL ON FUNCTION app_auth.migration_history() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_auth.migration_history() TO talmo_batch;

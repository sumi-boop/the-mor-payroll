-- Phase B ロールバック(1/2): baseline(全表)を削除する。**全データが消える**。
-- 先に 20261216000200_phase_b_rls_roles.down.sql を適用すること。
-- ローカル使い捨てDBのやり直し、または「PostgreSQL専用候補の取り下げ」のときだけ使う。SQLite版(Phase A)のデータはこのDBには無い。
-- 実行後は `prisma migrate resolve --rolled-back 20261216000100_phase_b_postgres_baseline` で履歴を戻す。
DROP SCHEMA IF EXISTS legacy CASCADE;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' LOOP
    EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.tablename);
  END LOOP;
END $$;

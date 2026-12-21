-- 既存の申請を破棄しない。申請がある場合、旧アプリへ戻してもこの表は保持する。
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.commute_requests') IS NOT NULL THEN
    LOCK TABLE public.commute_requests IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.commute_requests) THEN
      RAISE EXCEPTION '通勤手当の申請が残っています';
    END IF;
  END IF;
END
$$;
DROP TABLE IF EXISTS public.commute_requests;
DROP FUNCTION IF EXISTS app_auth.commute_access(TEXT, TEXT, TEXT);
COMMIT;

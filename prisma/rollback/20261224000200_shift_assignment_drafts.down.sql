-- 未公開の下書き(isDraft = true)が1件でも残っていれば、何も変更せずに失敗する。
-- 列だけ消すと下書きが公開済みの勤務として扱われてしまい、行を消すと店長の作業が失われるため、
-- 運用側で下書きを確定・公開するか破棄してから、改めてロールバックする。
-- 列が既に無ければ何もしない(再実行しても安全)。1つのDOブロックなので、失敗時は全体が取り消される。
DO $$
DECLARE
  draft_rows bigint;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'shift_assignments' AND column_name = 'isDraft'
  ) THEN
    EXECUTE 'SELECT count(*) FROM public.shift_assignments WHERE "isDraft" = true' INTO draft_rows;
    IF draft_rows > 0 THEN
      RAISE EXCEPTION 'rollback aborted: % unpublished draft shift_assignments (isDraft = true) exist; publish or discard them first', draft_rows;
    END IF;
    ALTER TABLE public.shift_assignments DROP COLUMN "isDraft";
  END IF;
END
$$;

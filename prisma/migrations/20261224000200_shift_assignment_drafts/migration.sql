-- 公開済みの期間の中の「未公開の下書き」。既存の勤務はすべて false(従来どおり期間の状態だけで公開が決まる)。
ALTER TABLE public.shift_assignments
  ADD COLUMN "isDraft" BOOLEAN NOT NULL DEFAULT false;

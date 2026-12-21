ALTER TABLE public.shift_assignments ADD COLUMN "fromPreference" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.shift_preferences ADD COLUMN "draftSuppressed" BOOLEAN NOT NULL DEFAULT false;

-- 既存の下書きで、店長が最後に削除した希望も、一括反映で復元しない。
UPDATE public.shift_preferences AS preference
SET "draftSuppressed" = true
WHERE (
  SELECT changes.action FROM public.shift_change_logs AS changes
  WHERE changes."companyId" = preference."companyId"
    AND changes."periodId" = preference."periodId"
    AND changes."employeeId" = preference."employeeId"
    AND changes.date = preference.date
  ORDER BY changes."createdAt" DESC, changes.id DESC
  LIMIT 1
) = 'delete';

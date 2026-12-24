import type { Db } from "./authz";

type LockedShiftPeriod = { status: string; publishedVersion: number };

/** 法人コンテキスト内で、希望反映・店長の編集・公開を期間ごとに直列化する。 */
export async function lockShiftPeriod(db: Db, companyId: string, periodId: string) {
  const [period] = await db.$queryRaw<LockedShiftPeriod[]>`
    SELECT status, "publishedVersion" FROM public.shift_periods
    WHERE id = ${periodId} AND "companyId" = ${companyId}
    FOR NO KEY UPDATE
  `;
  return period;
}

/** 提出が終わるまでは、照合に使う店舗の営業時間も固定する。 */
export async function lockShiftPreferenceRules(db: Db, companyId: string, periodId: string) {
  const [rules] = await db.$queryRaw<(LockedShiftPeriod & {
    preferenceHoursMode: string | null;
    preferenceHoursOpen: string | null;
    preferenceHoursClose: string | null;
    shiftTimeStepMinutes: number | null;
  })[]>`
    SELECT p.status, p."publishedVersion", s."preferenceHoursMode", s."preferenceHoursOpen", s."preferenceHoursClose", s."shiftTimeStepMinutes"
    FROM public.shift_periods p
    JOIN public.stores s ON s.id = p."storeId" AND s."companyId" = p."companyId"
    WHERE p.id = ${periodId} AND p."companyId" = ${companyId}
    FOR NO KEY UPDATE OF p FOR SHARE OF s
  `;
  return rules;
}

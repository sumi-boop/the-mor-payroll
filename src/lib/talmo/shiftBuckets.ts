/**
 * シフト期間(ShiftPeriod)を利用者に意識させない「日付ベース」の運用のための、画面・DBに依存しない計算。
 *
 * 考え方:
 *  - 従業員は日付と店舗だけを選んで希望を出し、店長は日付からシフト表を開く。期間の作成・選択・締切は無い。
 *  - ShiftPeriod は公開版・履歴(スナップショット)の単位として内部に残す。日付が既存の期間に含まれればその期間、
 *    どの期間にも含まれなければ「暦月」を、既存の期間(旧データを含む)と重ならない最大の隙間に切り詰めた範囲を使う。
 *  - 旧データで期間が重なっている日は、決まった規則で1つに決める(希望が既にある期間 → 開始日が新しい期間)。
 */
import { addDays, isValidDate } from "./time";

export type RangeLike = { id: string; startDate: string; endDate: string };

/** 技術上の下限・上限のみ(4桁年のJS日付計算が安全な 0100〜9998 年)。業務上の期間制限ではない */
export const MIN_SHIFT_DATE = "0100-01-01";
export const MAX_SHIFT_DATE = "9998-12-31";

/** 1回の希望提出で受け付ける日数の上限(複数の月にまたがってもよい) */
export const MAX_PREFERENCE_BATCH = 62;
/** 希望の読み取り範囲の上限(日数)。月表示の6週分を含む */
export const MAX_PREFERENCE_READ_DAYS = 100;

export function isShiftDate(date: string): boolean {
  return isValidDate(date) && date >= MIN_SHIFT_DATE && date <= MAX_SHIFT_DATE;
}

export const monthStart = (date: string) => `${date.slice(0, 7)}-01`;
export function monthEnd(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${date.slice(0, 7)}-${String(last).padStart(2, "0")}`;
}

/** 日付を含む期間(開始日が新しい順、同じなら ID 順)。重なりのある旧データでも順序が決まる */
export function periodsContaining<T extends RangeLike>(periods: T[], date: string): T[] {
  return periods
    .filter((p) => p.startDate <= date && date <= p.endDate)
    .sort((a, b) => (a.startDate === b.startDate ? (a.id < b.id ? -1 : 1) : a.startDate < b.startDate ? 1 : -1));
}

/**
 * 日付に使う期間を1つに決める。preferIds(その人・その日の希望が既に入っている期間など)があればそれを優先し、
 * なければ開始日が新しい期間。含む期間が無ければ undefined。
 */
export function pickPeriod<T extends RangeLike>(periods: T[], date: string, preferIds?: ReadonlySet<string>): T | undefined {
  const candidates = periodsContaining(periods, date);
  return (preferIds && candidates.find((p) => preferIds.has(p.id))) || candidates[0];
}

/**
 * 日付がどの期間にも含まれないとき、新しく作る範囲: 暦月を、既存の期間と重ならない最大の隙間に切り詰める。
 * 日付を含む期間が既にあるときは、その期間の範囲をそのまま返す(新しい期間は作らない)。
 */
export function bucketRange(date: string, periods: RangeLike[]): { startDate: string; endDate: string } {
  const containing = periodsContaining(periods, date)[0];
  if (containing) return { startDate: containing.startDate, endDate: containing.endDate };
  let startDate = monthStart(date);
  let endDate = monthEnd(date);
  for (const p of periods) {
    if (p.endDate < date) {
      const next = addDays(p.endDate, 1);
      if (next > startDate) startDate = next;
    } else if (p.startDate > date) {
      const prev = addDays(p.startDate, -1);
      if (prev < endDate) endDate = prev;
    }
  }
  return { startDate, endDate };
}

/** 範囲が重なる(両端を含む)か */
export const overlaps = (a: { startDate: string; endDate: string }, b: { startDate: string; endDate: string }) =>
  a.startDate <= b.endDate && b.startDate <= a.endDate;

/**
 * 従業員向けシフト公開範囲(店舗ごとのポリシー)の共通定義と、チームシフトの範囲検証(DB非依存)。
 * サーバー(services/shiftVisibility.ts)と画面が同じ定義を使う。
 */
import { daysBetween, isValidDate } from "./time";

export const SHIFT_VISIBILITIES = ["own_only", "counts_only", "team_names"] as const;
export type ShiftVisibility = (typeof SHIFT_VISIBILITIES)[number];
export const DEFAULT_SHIFT_VISIBILITY: ShiftVisibility = "own_only";

export function isShiftVisibility(v: unknown): v is ShiftVisibility {
  return typeof v === "string" && (SHIFT_VISIBILITIES as readonly string[]).includes(v);
}

export const SHIFT_VISIBILITY_LABELS: Record<ShiftVisibility, { label: string; description: string }> = {
  own_only: { label: "自分のシフトだけ", description: "従業員には、自分の公開済みシフトだけを表示します。他の人の出勤や人数は表示しません。(初期設定)" },
  counts_only: { label: "出勤人数だけ", description: "日ごとの出勤人数だけを表示します。他の人の名前・勤務時間は表示しません。" },
  team_names: { label: "出勤者の名前と時間", description: "同じ店舗の出勤者の名前と勤務時間を表示します。連絡先などは表示しません。" },
};

/** チームシフトの1回の取得で指定できる最大日数(両端を含む) */
export const MAX_TEAM_SHIFT_RANGE_DAYS = 62;

/** from/to を検証する。不正なら理由(日本語)を返し、正しければ null */
export function teamRangeProblem(from: string, to: string): string | null {
  if (!isValidDate(from) || !isValidDate(to)) return "日付の形式が正しくありません(YYYY-MM-DD)";
  if (from > to) return "開始日は終了日以前にしてください";
  if (daysBetween(from, to) + 1 > MAX_TEAM_SHIFT_RANGE_DAYS) return `期間は${MAX_TEAM_SHIFT_RANGE_DAYS}日以内にしてください`;
  return null;
}

/**
 * カレンダーの日セル「出勤N人」を店舗単位で合計する(DB非依存・画面と単体テストで共有)。
 *  - counts_only: counts の人数(本人込み)
 *  - team_names: 他の人の件数 + その店舗の自分(1人。同店・同日の複数枠でも重複させない)
 *  - own_only: 他人の総数が分からないので含めない(自分バッジだけ別に出す)
 * storeId を渡すとその店舗だけで数える。team は同一人物の複数枠を区別できない(IDを返さない)ため、枠数=人数とする。
 */
export function dayHeadcount(
  date: string,
  stores: { id: string; visibility: ShiftVisibility }[],
  data: { mine: { date: string; storeId: string }[]; counts: { date: string; storeId: string; count: number }[]; team: { date: string; storeId: string }[] },
  storeId?: string
): number {
  let total = 0;
  for (const s of stores) {
    if (storeId && s.id !== storeId) continue;
    if (s.visibility === "counts_only") {
      total += data.counts.filter((c) => c.date === date && c.storeId === s.id).reduce((a, c) => a + c.count, 0);
    } else if (s.visibility === "team_names") {
      total += data.team.filter((t) => t.date === date && t.storeId === s.id).length;
      if (data.mine.some((m) => m.date === date && m.storeId === s.id)) total += 1;
    }
  }
  return total;
}

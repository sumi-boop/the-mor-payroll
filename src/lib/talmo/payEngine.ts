/**
 * 時給者の給与計算エンジン(純粋関数・DB非依存)。原本「THE MOR｜シフト・給与システム 要件定義・Claude Code実装指示」4.3節 T01〜T06 に準拠。
 *
 * 計算規則(すべて明示。設定が無いものは推定せず、呼び出し側が要確認で止める):
 * - 基本賃金   = 時給 × 全実働時間(休憩を除く)。割増は含めない
 * - 深夜割増   = 時給 × 25% × 深夜(22:00〜翌05:00)の実働時間。法定休日・時間外と重なっても別に加算する
 * - 法定時間外 = 法定休日以外の日で、(a) 1日8時間を超えた分 と (b) 週40時間(週起算日は設定)を超えた分。
 *               (b)は(a)で数えた分を除いて累計するため、日と週で二重計上しない。割増25%
 * - 月60時間超 = 当月の法定時間外の累計を勤務順に追跡し、60時間を超えた部分は割増50%(25%ではなく50%)。
 *               60時間の到達が1勤務の途中なら、その勤務の時間外を境界で分割する
 * - 法定休日   = 設定された法定休日の勤務は全時間を休日労働とし、割増35%。時間外・週40時間・月60時間の累計には含めない。
 *               所定休日(法定でない休み)の勤務は通常の勤務日と同じ扱い
 * - 従業員ごと(holidayRule=employee) = 本人に指定した暦日(JST 0:00〜24:00)にある実働だけを休日労働(35%)にする。日またぎは暦日で分け、
 *               残りは開始日の通常労働として日・週に数える。月の帰属は勤務の開始日(勤務日)のまま
 * - 日またぎ勤務は開始日の勤務として扱う(日・週・休日の判定も開始日)
 * - 丸め       = 項目(基本・時間外25%・時間外50%・休日・深夜)ごとに「賃金×分×割増率」を整数で合算し、
 *               設定された方式(四捨五入/切捨て/切上げ)で、設定された単位(月内合算後に1回 / 日ごと)で円未満を処理する
 */
import { DAILY_REGULAR_MINUTES, addDays, eachDate, weekStartOf, weekdayOf } from "./time";

export const WEEKLY_REGULAR_MINUTES = 40 * 60;
export const MONTHLY_OT_THRESHOLD_MINUTES = 60 * 60;

export type RoundingMode = "round" | "floor" | "ceil";
export type RoundingScope = "month_item" | "day_item";
export const ROUNDING_MODES: RoundingMode[] = ["round", "floor", "ceil"];
export const ROUNDING_SCOPES: RoundingScope[] = ["month_item", "day_item"];
export const ROUNDING_MODE_LABELS: Record<RoundingMode, string> = { round: "四捨五入", floor: "切り捨て", ceil: "切り上げ" };
export const ROUNDING_SCOPE_LABELS: Record<RoundingScope, string> = {
  month_item: "月内の項目ごとに合算してから1回丸める",
  day_item: "日ごと・項目ごとに丸めてから合算する",
};

export type HolidayKind = "legal" | "scheduled";
/** employee: 従業員ごとに指定した暦日(EngineDay.holidayMinutes)だけが法定休日。共通の曜日・日付は使わない */
export type HolidayRule = "weekday" | "dates" | "employee";

export type PayRules = {
  /** 週の起算日(0=日 ... 6=土)。設定値であり推定しない */
  weekStartDay: number;
  /** weekday: 毎週の指定曜日が法定休日 / dates: 日付指定(holidays)の法定休日だけ */
  holidayRule: HolidayRule;
  legalHolidayWeekday: number | null;
  /** 日付ごとの明示指定(法定休日・所定休日)。曜日ルールより優先する */
  holidays: Map<string, HolidayKind>;
  roundingMode: RoundingMode;
  roundingScope: RoundingScope;
};

/** その日の休日区分。法定でも所定でもない通常の日は null */
export function holidayKindOf(rules: PayRules, date: string): HolidayKind | null {
  const explicit = rules.holidays.get(date);
  if (explicit) return explicit;
  if (rules.holidayRule === "weekday" && rules.legalHolidayWeekday != null && weekdayOf(date) === rules.legalHolidayWeekday) return "legal";
  return null;
}

/** 整数の分子/分母の丸め(分母>0、分子>=0) */
export function roundDiv(num: number, den: number, mode: RoundingMode): number {
  if (mode === "floor") return Math.floor(num / den);
  if (mode === "ceil") return Math.ceil(num / den);
  return Math.floor((2 * num + den) / (2 * den)); // 四捨五入(0.5は切り上げ)
}

/** 賃金×分×割増率(%) の分母: 60分 × 100% */
const DEN = 60 * 100;

export type EngineDay = {
  workDate: string;
  workMinutes: number;
  nightMinutes: number;
  wage: number;
  /** holidayRule=employee のとき: 勤務日(workDate)の実働のうち、指定された法定休日の暦日にある分(日またぎは暦日で分けた分) */
  holidayMinutes?: number;
  /** 前月など、週40時間の累計にだけ使う日(支給対象外) */
  lookback?: boolean;
};

export type HourlyPay = {
  workDays: number;
  workMinutes: number;
  /** 法定時間外(25%分+月60時間超の50%分) */
  overtimeMinutes: number;
  /** うち月60時間超(50%)の分 */
  overtimeOver60Minutes: number;
  /** 法定休日の労働(35%) */
  holidayMinutes: number;
  nightMinutes: number;
  baseSalary: number;
  /** 法定時間外の割増分のみ(25%分+50%分)。基本賃金は含まない */
  overtimeAllowance: number;
  /** うち月60時間超の50%分 */
  overtimeOver60Allowance: number;
  holidayAllowance: number;
  nightAllowance: number;
  /** 日ごとの内訳(画面・試験の説明用) */
  daily: {
    workDate: string;
    workMinutes: number;
    regularMinutes: number;
    dailyOvertimeMinutes: number;
    weeklyOvertimeMinutes: number;
    overtime25Minutes: number;
    overtime50Minutes: number;
    holidayMinutes: number;
    nightMinutes: number;
  }[];
};

type Items = "base" | "ot25" | "ot50" | "holiday" | "night";
const RATE: Record<Items, number> = { base: 100, ot25: 25, ot50: 50, holiday: 35, night: 25 };

export function calcHourlyPay(daysIn: EngineDay[], rules: PayRules): HourlyPay {
  // 同じ日の勤務(店舗応援を含む)は本人単位で合算する。賃金は日ごとに適用日で決まるため同日は同一
  const byDate = new Map<string, EngineDay>();
  for (const d of daysIn) {
    const cur = byDate.get(d.workDate);
    if (cur) {
      cur.workMinutes += d.workMinutes;
      cur.nightMinutes += d.nightMinutes;
      if (d.holidayMinutes !== undefined) cur.holidayMinutes = (cur.holidayMinutes ?? 0) + d.holidayMinutes;
      cur.lookback = cur.lookback && d.lookback;
    } else byDate.set(d.workDate, { ...d });
  }
  const days = [...byDate.values()].sort((a, b) => a.workDate.localeCompare(b.workDate));

  const weekRegular = new Map<string, number>(); // 週起算日 → その週の法定休日以外の通常労働(日8時間以内)の累計
  let overtimeCum = 0; // 当月の法定時間外の累計(勤務順)
  const acc = new Map<string, number>(); // `${item}|${bucket}` → Σ(賃金×分×割増率)
  const add = (item: Items, bucket: string, wage: number, minutes: number) => {
    if (minutes <= 0) return;
    const k = `${item}|${bucket}`;
    acc.set(k, (acc.get(k) ?? 0) + wage * minutes * RATE[item]);
  };

  const out: HourlyPay = {
    workDays: 0, workMinutes: 0, overtimeMinutes: 0, overtimeOver60Minutes: 0, holidayMinutes: 0, nightMinutes: 0,
    baseSalary: 0, overtimeAllowance: 0, overtimeOver60Allowance: 0, holidayAllowance: 0, nightAllowance: 0, daily: [],
  };

  for (const d of days) {
    // 従業員ごとの指定: 指定暦日にある分だけを休日労働とし、残りは開始日の通常労働として日・週に数える
    const perEmployee = rules.holidayRule === "employee";
    const holidayMin = perEmployee ? Math.min(Math.max(0, d.holidayMinutes ?? 0), d.workMinutes)
      : holidayKindOf(rules, d.workDate) === "legal" ? d.workMinutes : 0;
    const legal = holidayMin > 0 && holidayMin === d.workMinutes;
    let dailyOt = 0, weeklyOt = 0;
    if (!legal) {
      const ordinary = d.workMinutes - holidayMin;
      dailyOt = Math.max(0, ordinary - DAILY_REGULAR_MINUTES);
      const regular = ordinary - dailyOt;
      const ws = weekStartOf(d.workDate, rules.weekStartDay);
      const prior = weekRegular.get(ws) ?? 0;
      weeklyOt = Math.max(0, prior + regular - WEEKLY_REGULAR_MINUTES) - Math.max(0, prior - WEEKLY_REGULAR_MINUTES);
      weekRegular.set(ws, prior + regular);
    }
    if (d.lookback) continue; // 前月分は週の累計にだけ使い、支給・月60時間の累計には入れない

    const ot = dailyOt + weeklyOt;
    const ot25 = Math.min(ot, Math.max(0, MONTHLY_OT_THRESHOLD_MINUTES - overtimeCum));
    const ot50 = ot - ot25;
    overtimeCum += ot;
    const bucket = rules.roundingScope === "day_item" ? d.workDate : "month";
    add("base", bucket, d.wage, d.workMinutes);
    add("ot25", bucket, d.wage, ot25);
    add("ot50", bucket, d.wage, ot50);
    add("holiday", bucket, d.wage, holidayMin);
    add("night", bucket, d.wage, d.nightMinutes);

    if (d.workMinutes > 0) out.workDays += 1;
    out.workMinutes += d.workMinutes;
    out.overtimeMinutes += ot;
    out.overtimeOver60Minutes += ot50;
    out.holidayMinutes += holidayMin;
    out.nightMinutes += d.nightMinutes;
    out.daily.push({
      workDate: d.workDate, workMinutes: d.workMinutes, regularMinutes: d.workMinutes - holidayMin - ot,
      dailyOvertimeMinutes: dailyOt, weeklyOvertimeMinutes: weeklyOt, overtime25Minutes: ot25, overtime50Minutes: ot50,
      holidayMinutes: holidayMin, nightMinutes: d.nightMinutes,
    });
  }

  const amount = (item: Items) => {
    let sum = 0;
    for (const [k, num] of acc) if (k.startsWith(`${item}|`)) sum += roundDiv(num, DEN, rules.roundingMode);
    return sum;
  };
  out.baseSalary = amount("base");
  out.overtimeOver60Allowance = amount("ot50");
  out.overtimeAllowance = amount("ot25") + out.overtimeOver60Allowance;
  out.holidayAllowance = amount("holiday");
  out.nightAllowance = amount("night");
  return out;
}

/** 月給者の法定休日労働の時給基準(1/100円単位の整数)の上限。DBのCHECKと同じ値 */
export const MAX_HOLIDAY_BASIS_CENTS = 100_000_000;
/** 休日労働の割増込みの率: 通常の休日労働の賃金100% + 休日割増35% */
export const MONTHLY_HOLIDAY_RATE_PERCENT = 135;

export type MonthlyHolidayDay = {
  workDate: string;
  /** 本人に指定された法定休日の暦日にある実働(休憩除く)の分 */
  holidayMinutes: number;
  /** そのうち深夜帯(22:00〜翌5:00)の分 */
  holidayNightMinutes: number;
  /** 勤務日時点の適用条件にある休日労働の時給基準(1/100円)。未設定は null */
  basisCents: number | null;
};

/**
 * 月給者の法定休日労働(従業員ごとの指定のとき)。月給は通常の勤務日の分なので、休日の実働に
 * 基準時給×135%(休日の賃金100% + 休日割増35%)を加え、休日と深夜が重なる分には深夜25%を別に加える。
 * 時間外・固定残業代とは別。丸めは時給者と同じ設定(月内合算後に1回 / 日ごと)。
 * 基準が未設定の休日労働がある(missingBasis)場合は金額を確定できないので、呼び出し側が要確認で止める。
 */
export function calcMonthlyHolidayPay(days: MonthlyHolidayDay[], rules: Pick<PayRules, "roundingMode" | "roundingScope">) {
  const acc = new Map<string, { holiday: number; night: number }>();
  let missingBasis = false, holidayMinutes = 0, nightMinutes = 0;
  for (const d of days) {
    if (d.holidayMinutes <= 0) continue;
    if (d.basisCents == null || d.basisCents <= 0) { missingBasis = true; continue; }
    const night = Math.min(Math.max(0, d.holidayNightMinutes), d.holidayMinutes);
    const k = rules.roundingScope === "day_item" ? d.workDate : "month";
    const cur = acc.get(k) ?? { holiday: 0, night: 0 };
    cur.holiday += d.basisCents * d.holidayMinutes * MONTHLY_HOLIDAY_RATE_PERCENT;
    cur.night += d.basisCents * night * RATE.night;
    acc.set(k, cur);
    holidayMinutes += d.holidayMinutes;
    nightMinutes += night;
  }
  let holidayAllowance = 0, nightAllowance = 0;
  // 基準は1/100円なので分母は DEN×100
  for (const v of acc.values()) {
    holidayAllowance += roundDiv(v.holiday, DEN * 100, rules.roundingMode);
    nightAllowance += roundDiv(v.night, DEN * 100, rules.roundingMode);
  }
  return { holidayAllowance, nightAllowance, holidayMinutes, nightMinutes, missingBasis };
}

/**
 * holidayRule=employee で、勤務のあった週のうち法定休日の指定が1日もない週の起算日(古い順)。
 * 勤務のない日から休日を推定しない。指定の有無だけを見る
 */
export function unsetHolidayWeeks(workDates: Iterable<string>, designated: ReadonlySet<string>, weekStartDay: number): string[] {
  const weeks = new Set<string>();
  for (const d of workDates) weeks.add(weekStartOf(d, weekStartDay));
  return [...weeks].filter((ws) => !eachDate(ws, addDays(ws, 6)).some((d) => designated.has(d))).sort();
}

/** 月初を含む週の起算日。週40時間の累計に、前月の同じ週の勤務を含めるために読み込む範囲の開始日 */
export function lookbackStart(firstOfMonth: string, weekStartDay: number): string {
  return weekStartOf(firstOfMonth, weekStartDay);
}

// ---------------- 固定残業代(月給者) ----------------

export type FixedOvertime = {
  /** 月給条件に設定された固定残業代 */
  fixedAmount: number;
  /** 承認済みの、法定時間外のみ対象の実績額 */
  targetAmount: number;
  /** 固定分を超えた額(支給する) */
  excess: number;
  /** 支払う固定残業相当額 = max(固定分, 実績額) = 固定分 + 超過 */
  pay: number;
};

/**
 * 固定残業代の精算。対象は法定時間外のみ(深夜・休日は混ぜない)。
 * 実績額が固定分以下なら固定分を支払い、超えたら超過分を加えて支払う。
 */
export function calcFixedOvertime(fixedAmount: number, targetAmount: number): FixedOvertime {
  const excess = Math.max(0, targetAmount - fixedAmount);
  return { fixedAmount, targetAmount, excess, pay: fixedAmount + excess };
}

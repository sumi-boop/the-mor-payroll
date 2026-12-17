/**
 * 曜日・時間帯別の必要人数(純粋関数・DB非依存。サーバーと画面の両方から使う)。
 *
 * - 1設定 = 曜日(0=日…6=土) / 開始時刻 / 終了時刻 / 必要人数。
 * - 終了時刻が開始時刻以前なら日またぎ(終了は翌日)。開始=終了は24時間。
 * - 人数0は「設定なし」として扱い、保存時に取り除く。
 * - 同一店舗の設定は、日またぎで翌日に食い込む部分も含めて、1週間の時間軸上で重ならないこと。
 *   (例: 月 22:00〜02:00 と 火 01:00〜05:00 は、火曜の 01:00〜02:00 が重なるので不可)
 * - 不足判定は、日付ごとに「その日の時間軸(0〜1440分)」を区切り、各区間の必要人数と、その区間に勤務が重なる人数を比べる。
 *   前日から続く日またぎの勤務・設定も、その日の区間として数える。
 */
import { isValidTime } from "./time";

export const DAY_MINUTES = 24 * 60;
const WEEK_MINUTES = 7 * DAY_MINUTES;
export const MAX_HEADCOUNT = 99;
export const MAX_SLOTS_PER_STORE = 100;
export const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"] as const;

export type StaffingSlot = { weekday: number; startTime: string; endTime: string; headcount: number };

export class StaffingValidationError extends Error {}

export function toMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

export function fromMinutes(minutes: number): string {
  const m = ((minutes % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** 終了が開始以前なら翌日(日またぎ)。開始=終了は24時間 */
export function isOvernight(startTime: string, endTime: string): boolean {
  return toMinutes(endTime) <= toMinutes(startTime);
}

/** 設定の時間帯(その曜日0:00からの分)。日またぎは end が 1440 を超える */
export function slotSpan(slot: Pick<StaffingSlot, "startTime" | "endTime">): { start: number; end: number } {
  const start = toMinutes(slot.startTime);
  let end = toMinutes(slot.endTime);
  if (end <= start) end += DAY_MINUTES;
  return { start, end };
}

export function slotLabel(slot: Pick<StaffingSlot, "weekday" | "startTime" | "endTime">): string {
  const next = isOvernight(slot.startTime, slot.endTime) ? "翌" : "";
  return `${WEEKDAY_LABELS[slot.weekday]}曜 ${slot.startTime}〜${next}${slot.endTime}`;
}

function checkSlotShape(raw: unknown, index: number): StaffingSlot {
  const s = raw as Partial<StaffingSlot> | null;
  const row = `${index + 1}行目`;
  if (!s || typeof s !== "object") throw new StaffingValidationError(`${row}: 設定の形式が正しくありません`);
  if (!Number.isInteger(s.weekday) || (s.weekday as number) < 0 || (s.weekday as number) > 6) {
    throw new StaffingValidationError(`${row}: 曜日が正しくありません`);
  }
  if (typeof s.startTime !== "string" || !isValidTime(s.startTime) || typeof s.endTime !== "string" || !isValidTime(s.endTime)) {
    throw new StaffingValidationError(`${row}: 時刻が正しくありません(HH:MM)`);
  }
  if (!Number.isInteger(s.headcount) || (s.headcount as number) < 0 || (s.headcount as number) > MAX_HEADCOUNT) {
    throw new StaffingValidationError(`${row}: 必要人数は0〜${MAX_HEADCOUNT}の整数で指定してください`);
  }
  return { weekday: s.weekday as number, startTime: s.startTime, endTime: s.endTime, headcount: s.headcount as number };
}

/** 1週間の時間軸(日曜0:00起点・分)での占有区間。日曜をまたぐ分は週の先頭へ折り返す */
function weekIntervals(slot: StaffingSlot): [number, number][] {
  const { start, end } = slotSpan(slot);
  const from = slot.weekday * DAY_MINUTES + start;
  const to = slot.weekday * DAY_MINUTES + end;
  if (to <= WEEK_MINUTES) return [[from, to]];
  return [
    [from, WEEK_MINUTES],
    [0, to - WEEK_MINUTES],
  ];
}

/** 重なる2設定を返す(無ければ null)。人数0の設定は対象外 */
export function findOverlap(slots: StaffingSlot[]): [StaffingSlot, StaffingSlot] | null {
  const active = slots.filter((s) => s.headcount > 0);
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = weekIntervals(active[i]);
      const b = weekIntervals(active[j]);
      if (a.some(([af, at]) => b.some(([bf, bt]) => af < bt && bf < at))) return [active[i], active[j]];
    }
  }
  return null;
}

/**
 * 保存前の検証と正規化。形式不正・重複は StaffingValidationError(画面にそのまま理由を出せる文面)。
 * 人数0は取り除く。並びは曜日→開始時刻の順。
 */
export function normalizeSlots(rawSlots: unknown[]): StaffingSlot[] {
  if (rawSlots.length > MAX_SLOTS_PER_STORE) {
    throw new StaffingValidationError(`設定は1店舗あたり${MAX_SLOTS_PER_STORE}件までです`);
  }
  const checked = rawSlots.map(checkSlotShape);
  const active = checked.filter((s) => s.headcount > 0);
  const overlap = findOverlap(active);
  if (overlap) {
    throw new StaffingValidationError(`時間帯が重なっています: ${slotLabel(overlap[0])} と ${slotLabel(overlap[1])}。重ならないように修正してください`);
  }
  return active.sort((a, b) => a.weekday - b.weekday || toMinutes(a.startTime) - toMinutes(b.startTime));
}

// ---------------------------------------------------------------------------
// 不足判定
// ---------------------------------------------------------------------------

/** 勤務(その日 date の 0:00 からの分で表した区間)。日またぎは end が 1440 を超える */
/** key は同じ人の勤務を1人と数えるための識別子(従業員ID等)。省略時は勤務1件=1人 */
export type WorkSpan = { start: number; end: number; key?: string };

export type CoverageSegment = {
  /** その日の0:00からの分。日をまたぐ設定は当日分だけに切って返す(0〜1440) */
  start: number;
  end: number;
  required: number;
  /** この区間の全体に勤務している人数(区間は境界で細かく切るので、区間の途中で増減しない) */
  assigned: number;
  shortage: number;
};

export type DayCoverage = {
  date: string;
  /** その日の必要人数の最大(設定が無い日は0) */
  required: number;
  /** 必要人数がある区間の配置人数の最小(設定が無い日は、その日に勤務がある人数) */
  assigned: number;
  /** 区間ごとの不足の最大 */
  shortage: number;
  /** 不足している区間(隣接して同じ内容のものは結合済み) */
  gaps: CoverageSegment[];
  /** 必要人数がある区間(不足の有無によらない。結合済み) */
  segments: CoverageSegment[];
};

/** 設定を、その日(曜日 weekday)の時間軸(0〜1440分)に切り出す。前日の日またぎ分も含める */
export function requirementsForDay(slots: StaffingSlot[], weekday: number): { start: number; end: number; headcount: number }[] {
  const out: { start: number; end: number; headcount: number }[] = [];
  const prev = (weekday + 6) % 7;
  for (const s of slots) {
    if (s.headcount <= 0) continue;
    const { start, end } = slotSpan(s);
    if (s.weekday === weekday) out.push({ start, end: Math.min(end, DAY_MINUTES), headcount: s.headcount });
    if (s.weekday === prev && end > DAY_MINUTES) out.push({ start: 0, end: end - DAY_MINUTES, headcount: s.headcount });
  }
  return out;
}

function mergeSegments(segs: CoverageSegment[]): CoverageSegment[] {
  const out: CoverageSegment[] = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (last && last.end === s.start && last.required === s.required && last.assigned === s.assigned) last.end = s.end;
    else out.push({ ...s });
  }
  return out;
}

/**
 * 1日分の不足判定。
 * @param slots 店舗の曜日・時間帯設定(全曜日分)
 * @param weekday その日の曜日
 * @param works その日の時間軸に重なる勤務(前日からの日またぎは start が負の値/当日開始は0以上。end は1440超も可)
 */
function distinctPeople(ws: WorkSpan[]): number {
  return new Set(ws.map((w, i) => w.key ?? `#${i}`)).size;
}

export function evaluateDay(date: string, slots: StaffingSlot[], weekday: number, works: WorkSpan[]): DayCoverage {
  const reqs = requirementsForDay(slots, weekday);
  const cuts = new Set<number>([0, DAY_MINUTES]);
  for (const r of reqs) {
    cuts.add(r.start);
    cuts.add(r.end);
  }
  for (const w of works) {
    cuts.add(Math.max(0, Math.min(DAY_MINUTES, w.start)));
    cuts.add(Math.max(0, Math.min(DAY_MINUTES, w.end)));
  }
  const points = [...cuts].sort((a, b) => a - b);
  const all: CoverageSegment[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const start = points[i];
    const end = points[i + 1];
    const required = reqs.filter((r) => r.start <= start && end <= r.end).reduce((n, r) => n + r.headcount, 0);
    const assigned = distinctPeople(works.filter((w) => w.start <= start && end <= w.end));
    all.push({ start, end, required, assigned, shortage: Math.max(0, required - assigned) });
  }
  const needed = all.filter((s) => s.required > 0);
  const segments = mergeSegments(needed);
  const gaps = mergeSegments(needed.filter((s) => s.shortage > 0));
  return {
    date,
    required: needed.reduce((n, s) => Math.max(n, s.required), 0),
    assigned: needed.length ? needed.reduce((n, s) => Math.min(n, s.assigned), Infinity) : distinctPeople(works.filter((w) => w.end > 0 && w.start < DAY_MINUTES)),
    shortage: needed.reduce((n, s) => Math.max(n, s.shortage), 0),
    gaps,
    segments,
  };
}

export function minutesRangeLabel(start: number, end: number): string {
  const e = end >= DAY_MINUTES ? "24:00" : fromMinutes(end);
  return `${fromMinutes(start)}〜${e}`;
}

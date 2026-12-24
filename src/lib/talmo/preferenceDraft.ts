/**
 * 従業員の希望シフト提出(スマホの月カレンダー → 日付 → 勤務先と時刻 → まとめて提出)の、画面に依存しない計算。
 *
 * 考え方:
 *  - サーバーに保存済みの希望(saved)と、画面で変えた分(edits。日付 → 入力)を分けて持つ。edits は「保存済みと違う日」だけを表す。
 *    編集中の状態は期間(勤務先)ごとに持ち、期間を切り替えても失われない。提出が通ったら、その日の edits を消す。
 *  - 提出するのは edits の日だけ(同じ日は上書き、1日1件。APIの契約は従来のまま)。保存済みの日を「未入力」へ戻す操作はAPIにないため作らない
 *    (編集を元に戻すだけ)。
 *  - 終了時刻が開始時刻より前なら、日またぎ(翌日の終了)として扱う。同じ時刻は無効。
 */

export type PrefKind = "work" | "standby" | "off";
export type PrefEntry = { kind: PrefKind; startTime: string; endTime: string };
export type SavedPref = { date: string; kind: string; startTime: string | null; endTime: string | null };
export type DayStatus = "submitted" | "editing" | "empty";
export type SubmitItem = { date: string; kind: "off" } | { date: string; kind: "work" | "standby"; startTime: string; endTime: string };

export const DEFAULT_START = "10:00";
export const DEFAULT_END = "18:00";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const pad = (n: number) => String(n).padStart(2, "0");

export const isDate = (v: string) => DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
export const isTime = (v: string) => TIME_RE.test(v);
export const inPeriod = (date: string, start: string, end: string) => date >= start && date <= end;

/** 期間にかかる月(YYYY-MM)を、月跨ぎも含めて古い順に返す */
export function monthsOfPeriod(start: string, end: string): string[] {
  const out: string[] = [];
  if (!isDate(start) || !isDate(end) || start > end) return out;
  let y = Number(start.slice(0, 4));
  let m = Number(start.slice(5, 7));
  const last = end.slice(0, 7);
  for (let guard = 0; guard < 24; guard++) {
    const key = `${y}-${pad(m)}`;
    out.push(key);
    if (key >= last) break;
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

/** 月のカレンダー(日曜始まり)。月初の前の空きは null */
export function monthCells(month: string): (string | null)[] {
  const [y, m] = month.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [...Array.from({ length: first }, () => null), ...Array.from({ length: days }, (_, i) => `${month}-${pad(i + 1)}`)];
}

/** 最初に見せる月: 今日が期間内なら今日の月、期間より前なら期間の最初の月、期間を過ぎていれば最後の月 */
export function initialMonth(start: string, end: string, today: string): string {
  if (inPeriod(today, start, end)) return today.slice(0, 7);
  return today < start ? start.slice(0, 7) : end.slice(0, 7);
}

/* ---- 表示ブロック(1か月 / 半月 / 1週間)。日付は日本時間のカレンダー日(YYYY-MM-DD)のまま扱い、時刻・タイムゾーン変換はしない ---- */

export type ViewMode = "month" | "half" | "week";
export const VIEW_MODES: ViewMode[] = ["month", "half", "week"];
export const VIEW_LABEL: Record<ViewMode, string> = { month: "1か月", half: "半月", week: "1週間" };
export type Block = { start: string; end: string };

/** 日付に日数を足す(月・年跨ぎ対応。UTCの暦で計算するので端末のタイムゾーンに依存しない) */
export function addDays(date: string, n: number): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** 日付を含む表示ブロック。1か月=1日〜月末、半月=1〜15日/16日〜月末、1週間=月曜〜日曜 */
export function blockOf(mode: ViewMode, date: string): Block {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  const ym = date.slice(0, 7);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (mode === "month") return { start: `${ym}-01`, end: `${ym}-${pad(lastDay)}` };
  if (mode === "half") return d <= 15 ? { start: `${ym}-01`, end: `${ym}-15` } : { start: `${ym}-16`, end: `${ym}-${pad(lastDay)}` };
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0=日
  const sinceMonday = (dow + 6) % 7;
  const start = addDays(date, -sinceMonday);
  return { start, end: addDays(start, 6) };
}

/** 前(-1)・次(+1)のブロックの先頭日。この日を含むブロックが隣のブロックになる */
export function adjacentAnchor(block: Block, dir: -1 | 1): string {
  return dir < 0 ? addDays(block.start, -1) : addDays(block.end, 1);
}

/** ブロックの日付(連続)。月・半月は日曜始まりの曜日位置に合わせて先頭に空き(null)を入れる。1週間は月曜始まりで空きなし */
export function blockCells(mode: ViewMode, block: Block): (string | null)[] {
  const days: string[] = [];
  for (let d = block.start; d <= block.end && days.length < 32; d = addDays(d, 1)) days.push(d);
  if (mode === "week") return days;
  const lead = new Date(`${block.start}T00:00:00Z`).getUTCDay();
  return [...Array.from({ length: lead }, () => null), ...days];
}

/** 曜日の見出し(1週間は月曜始まり、それ以外は日曜始まり) */
export function weekHeader(mode: ViewMode): string[] {
  const w = ["日", "月", "火", "水", "木", "金", "土"];
  return mode === "week" ? [...w.slice(1), w[0]] : w;
}

const md2 = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
export function blockTitle(mode: ViewMode, block: Block): string {
  const ymLabel = `${block.start.slice(0, 4)}年${Number(block.start.slice(5, 7))}月`;
  if (mode === "month") return ymLabel;
  if (mode === "half") return `${ymLabel} ${Number(block.start.slice(8, 10))}〜${Number(block.end.slice(8, 10))}日`;
  // 1週間: 年を跨ぐときだけ両端に年を付ける(例: 2026/12/28〜2027/1/3)。それ以外は年を先頭に1回
  const sy = block.start.slice(0, 4);
  const ey = block.end.slice(0, 4);
  if (sy !== ey) return `${sy}/${md2(block.start)}〜${ey}/${md2(block.end)}`;
  return `${sy}年 ${md2(block.start)}〜${md2(block.end)}`;
}

/** 期間(受付範囲)内で、ブロックにかかる日数の範囲。範囲が重ならなければ null */
export function blockWithinPeriod(block: Block, start: string, end: string): Block | null {
  const s = block.start > start ? block.start : start;
  const e = block.end < end ? block.end : end;
  return s <= e ? { start: s, end: e } : null;
}

/** 開く時に見せる日(アンカー): 今日が期間内なら今日、期間より前なら期間の最初、過ぎていれば最後の日 */
export function initialAnchor(start: string, end: string, today: string): string {
  if (inPeriod(today, start, end)) return today;
  return today < start ? start : end;
}

/** 編集のうち、指定ブロックの内にある日数と、ブロックの外にある日数 */
export function splitEditCount(edits: Record<string, PrefEntry>, block: Block): { inside: number; outside: number } {
  let inside = 0;
  let outside = 0;
  for (const d of Object.keys(edits)) {
    if (inPeriod(d, block.start, block.end)) inside += 1;
    else outside += 1;
  }
  return { inside, outside };
}

export function savedMap(prefs: SavedPref[]): Record<string, PrefEntry> {
  const out: Record<string, PrefEntry> = {};
  for (const p of prefs) {
    if (p.kind === "work" || p.kind === "standby") out[p.date] = { kind: p.kind, startTime: p.startTime ?? DEFAULT_START, endTime: p.endTime ?? DEFAULT_END };
    else if (p.kind === "off") out[p.date] = { kind: "off", startTime: DEFAULT_START, endTime: DEFAULT_END };
  }
  return out;
}

/** 同じ希望か。休み希望は時刻を見ない */
export function sameEntry(a: PrefEntry | undefined, b: PrefEntry | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === "off" || (a.startTime === b.startTime && a.endTime === b.endTime);
}

/** 画面に出す入力(編集中があればそれ、なければ保存済み) */
export function effectiveEntry(saved: Record<string, PrefEntry>, edits: Record<string, PrefEntry>, date: string): PrefEntry | undefined {
  return edits[date] ?? saved[date];
}

export function dayStatus(saved: Record<string, PrefEntry>, edits: Record<string, PrefEntry>, date: string): DayStatus {
  const e = edits[date];
  if (e && !sameEntry(e, saved[date])) return "editing";
  return saved[date] ? "submitted" : "empty";
}

export const STATUS_LABEL: Record<DayStatus, string> = { submitted: "提出済み", editing: "編集中", empty: "未入力" };

/** 保存済みと同じになった編集を取り除く(「編集中」が残り続けないように) */
export function pruneEdits(saved: Record<string, PrefEntry>, edits: Record<string, PrefEntry>): Record<string, PrefEntry> {
  const out: Record<string, PrefEntry> = {};
  for (const [d, e] of Object.entries(edits)) if (!sameEntry(e, saved[d])) out[d] = e;
  return out;
}

export function crossesMidnight(e: PrefEntry): boolean {
  return e.kind !== "off" && isTime(e.startTime) && isTime(e.endTime) && e.endTime < e.startTime;
}

/** 入力の誤り(なければ null)。勤務希望は開始・終了が必要で、同じ時刻は不可。終了が開始より前なら翌日の終了として許可 */
export function validateEntry(e: PrefEntry): string | null {
  if (e.kind === "off") return null;
  if (!isTime(e.startTime) || !isTime(e.endTime)) return "開始と終了の時刻を入力してください";
  if (e.startTime === e.endTime) return "開始と終了が同じ時刻です";
  return null;
}

const shortTime = (t: string) => `${Number(t.slice(0, 2))}:${t.slice(3, 5)}`;

export function entryLabel(e: PrefEntry | undefined): string {
  if (!e) return "未入力";
  if (e.kind === "off") return "休み希望";
  return `${e.kind === "standby" ? "応援可能" : "勤務希望"} ${e.startTime}〜${crossesMidnight(e) ? "翌" + shortTime(e.endTime) : e.endTime}`;
}

/** 提出する内容(期間内の、保存済みと違う日だけ。日付順)と、最初の入力誤り */
export function buildSubmit(
  saved: Record<string, PrefEntry>,
  edits: Record<string, PrefEntry>,
  start: string,
  end: string
): { items: SubmitItem[]; invalid: { date: string; message: string } | null } {
  const items: SubmitItem[] = [];
  let invalid: { date: string; message: string } | null = null;
  for (const date of Object.keys(edits).sort()) {
    const e = edits[date];
    if (!inPeriod(date, start, end) || sameEntry(e, saved[date])) continue;
    const msg = validateEntry(e);
    if (msg) {
      invalid ??= { date, message: msg };
      continue;
    }
    items.push(e.kind === "off" ? { date, kind: "off" } : { date, kind: e.kind, startTime: e.startTime, endTime: e.endTime });
  }
  return { items, invalid };
}

/** 提出が通ったあと、提出した内容のままの編集だけを消す(送信中に別の日・別の値へ変えた編集は残す) */
export function clearSubmitted(edits: Record<string, PrefEntry>, items: SubmitItem[]): Record<string, PrefEntry> {
  const out = { ...edits };
  for (const it of items) {
    const cur = out[it.date];
    if (!cur) continue;
    const sent: PrefEntry = it.kind === "off" ? { kind: "off", startTime: DEFAULT_START, endTime: DEFAULT_END } : { kind: it.kind, startTime: it.startTime, endTime: it.endTime };
    if (sameEntry(cur, sent)) delete out[it.date];
  }
  return out;
}

/* ---- 期間のない提出(日付と勤務先だけ)。サーバーの上限(shiftBuckets.ts)と同じ値 ---- */

/** 選べる日付の範囲と、1回の提出日数の上限 */
export const PREF_MIN_DATE = "0100-01-01";
export const PREF_MAX_DATE = "9998-12-31";
export const MAX_SUBMIT_DAYS = 62;

/** 月選択(YYYY-MM)の値から、その月の1日。範囲外・不正な値は null */
export function monthAnchor(value: string): string | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null;
  const date = `${value}-01`;
  return date >= PREF_MIN_DATE && date <= PREF_MAX_DATE ? date : null;
}

/** 表示ブロックの前後へ移動できるか(日付の範囲の端だけが行き止まり) */
export const canMoveBlock = (block: Block, dir: -1 | 1) => (dir < 0 ? block.start > PREF_MIN_DATE : block.end < PREF_MAX_DATE);

/** 勤務先と日付で、期間を持たない提出の公開済み判定: その日を含む既存の期間のうち、開始日が最も新しいものが公開済みか */
export function publishedOn(coverage: { storeId: string; startDate: string; endDate: string; status: string }[], storeId: string, date: string): boolean {
  let best: { startDate: string; status: string } | undefined;
  for (const c of coverage) {
    if (c.storeId === storeId && inPeriod(date, c.startDate, c.endDate) && (!best || c.startDate > best.startDate)) best = c;
  }
  return best?.status === "published";
}

export function isDeadlinePassed(deadlineIso: string | null, nowMs: number): boolean {
  if (!deadlineIso) return false;
  const t = Date.parse(deadlineIso);
  return Number.isFinite(t) && t < nowMs;
}

/** 読み込み済みの日付範囲を、重なる・隣り合うものどうし1つにまとめる(読み込みを重ねても件数が増え続けない) */
export function mergeRanges(ranges: { from: string; to: string }[]): { from: string; to: string }[] {
  const next = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const out: { from: string; to: string }[] = [];
  for (const r of [...ranges].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))) {
    const last = out[out.length - 1];
    if (last && r.from <= next(last.to)) {
      if (r.to > last.to) last.to = r.to;
    } else out.push({ ...r });
  }
  return out;
}

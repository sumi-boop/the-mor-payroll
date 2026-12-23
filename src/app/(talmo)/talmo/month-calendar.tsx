"use client";

/** 従業員の公開シフトと店長の公開シフト(履歴)が共有する、月カレンダーの部品。過去・未来の月の下限・上限は設けない(年月 0001-01〜9999-12 の範囲) */
import { useEffect, useId, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MONTH_RE } from "@/lib/talmo/time";

export const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
export const pad = (n: number) => String(n).padStart(2, "0");
/** 年月("YYYY-MM")をUTCの月初に直す。ISO文字列で読むので、年1〜99も西暦のまま扱える(Date.UTCは0〜99を1900年代にする) */
const monthStart = (month: string) => new Date(`${month}-01T00:00:00Z`);
export const lastDayOf = (month: string) => {
  const d = monthStart(month);
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.getUTCDate();
};
export const shiftMonth = (month: string, delta: number) => {
  const d = monthStart(month);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${pad(d.getUTCMonth() + 1)}`;
};
export const monthLabel = (month: string) => `${month.slice(0, 4)}年${Number(month.slice(5, 7))}月`;
export const longDay = (date: string) => `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日(${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]})`;
/** 1か月ぶんの取得範囲(両端を含む) */
export const monthRange = (month: string) => ({ from: `${month}-01`, to: `${month}-${pad(lastDayOf(month))}` });

/** 年月で表せる範囲(ISO形式 YYYY-MM の0001-01〜9999-12)。直近だけに限らない */
export const MONTH_MIN = "0001-01";
export const MONTH_MAX = "9999-12";
export const isSelectableMonth = (value: string) => MONTH_RE.test(value) && value >= MONTH_MIN && value <= MONTH_MAX;

/** 前の月・次の月と、年月を直接指定して移動するための入力 */
export function MonthNav({ month, onMonth, extra }: { month: string; onMonth: (month: string) => void; extra?: React.ReactNode }) {
  const inputId = useId();
  const [draft, setDraft] = useState(month);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraft(month);
    setInvalid(false);
  }, [month]);
  const jump = (value: string) => {
    setDraft(value);
    if (!value) return;
    if (isSelectableMonth(value)) {
      setInvalid(false);
      if (value !== month) onMonth(value);
    } else setInvalid(true);
  };
  return (
    <div className="mb-2 border-b border-talmo-divider pb-2">
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" className="h-11 w-11 p-0 text-primary" disabled={month <= MONTH_MIN} onClick={() => onMonth(shiftMonth(month, -1))} aria-label="前の月へ"><ChevronLeft className="size-5" aria-hidden="true" /></Button>
        <h3 className="text-base font-bold tabular-nums" aria-live="polite">{monthLabel(month)}</h3>
        <Button type="button" variant="ghost" className="h-11 w-11 p-0 text-primary" disabled={month >= MONTH_MAX} onClick={() => onMonth(shiftMonth(month, 1))} aria-label="次の月へ"><ChevronRight className="size-5" aria-hidden="true" /></Button>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        <label htmlFor={inputId} className="text-xs text-muted-foreground">年月を指定</label>
        <Input id={inputId} type="month" className="h-11 w-44" placeholder="YYYY-MM" pattern="\d{4}-\d{2}" min={MONTH_MIN} max={MONTH_MAX} value={draft} aria-invalid={invalid} onChange={(e) => jump(e.target.value)} />
        {extra}
      </div>
      {invalid && <p role="alert" className="mt-1 text-center text-xs text-error-text">YYYY-MM の形式で、{MONTH_MIN}〜{MONTH_MAX}の範囲で指定してください</p>}
    </div>
  );
}

/** 月の日付セルの並び。セルの中身は renderDay が決める(曜日の見出し・月初の空きを含む) */
export function MonthGrid({ month, renderDay }: { month: string; renderDay: (date: string) => React.ReactNode }) {
  const days = Array.from({ length: lastDayOf(month) }, (_, i) => `${month}-${pad(i + 1)}`);
  const offset = new Date(`${month}-01T00:00:00Z`).getUTCDay();
  return (
    <>
      <div className="grid grid-cols-7 gap-px text-center text-xs font-semibold text-muted-foreground" aria-hidden="true">
        {WEEK.map((w) => <span key={w} className="py-1">{w}</span>)}
      </div>
      <div className="grid grid-cols-7 gap-px" role="group" aria-label={`${monthLabel(month)}のカレンダー`}>
        {Array.from({ length: offset }, (_, i) => <span key={`b${i}`} aria-hidden="true" />)}
        {days.map((date) => renderDay(date))}
      </div>
    </>
  );
}

/** 日付セルのボタン(自分/人数の小さな表示つき) */
export function DayCell({ date, today, selected, label, badges, tint, onSelect }: {
  date: string; today: string; selected: boolean; label: string; badges?: React.ReactNode; tint?: boolean; onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={selected}
      onClick={onSelect}
      className={`flex min-h-11 min-w-0 flex-col items-center justify-center rounded-md px-0.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${selected ? "bg-talmo-leaf font-bold ring-1 ring-inset ring-primary" : tint ? "bg-talmo-paper" : ""} ${date === today ? "font-bold" : ""}`}
    >
      <span className="text-sm tabular-nums">{Number(date.slice(8, 10))}</span>
      {badges && <span className="flex items-center gap-0.5 text-[10px] leading-3" aria-hidden="true">{badges}</span>}
    </button>
  );
}

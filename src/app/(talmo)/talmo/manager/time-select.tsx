"use client";

import { useMemo } from "react";
import { cn } from "@/lib/utils";
import { isOnShiftTimeGrid, shiftTimeGrid } from "@/lib/talmo/shiftTimeStep";
import { selectCls } from "../kit";

/**
 * 勤務時間の刻みに合う時刻だけを選べる時刻の選択欄。
 * type="time" の step はスマートフォンの標準ピッカーでは分を絞れないため、選択肢を明示して使う。
 * 既存の値が刻み外でも、その値は「現在の値」として表示し、選び直さなければそのまま保てる(keep は保存済みの元の値)。
 * 新しく選べるのは刻みに合う時刻だけ。ラベルは呼び出し側の <label htmlFor={id}> が付ける。
 */
export function TimeSelect({ id, value, step, onChange, keep, required, disabled, className, "aria-label": ariaLabel }: {
  id: string;
  value: string;
  step: number;
  onChange: (value: string) => void;
  /** 保存済みの元の値。刻み外でも選択肢に残す */
  keep?: string | null;
  required?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  const grid = useMemo(() => shiftTimeGrid(step), [step]);
  const offGrid = [...new Set([value, keep].filter((time): time is string => !!time && /^\d\d:\d\d$/.test(time) && !isOnShiftTimeGrid(time, step)))].sort();
  return (
    <select id={id} aria-label={ariaLabel} required={required} disabled={disabled} value={value} className={cn(selectCls, "tabular-nums", className)}
      onChange={(e) => onChange(e.target.value)}>
      <option value="">--:--</option>
      {[...grid.map((time) => ({ time, current: false })), ...offGrid.map((time) => ({ time, current: true }))]
        .sort((a, b) => a.time.localeCompare(b.time))
        .map(({ time, current }) => <option key={time} value={time}>{current ? `${time}（${step}分刻み外・現在の値）` : time}</option>)}
    </select>
  );
}

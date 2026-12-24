"use client";

import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { DAY_MINUTES, fromMinutes } from "@/lib/talmo/staffing";
import { cn } from "@/lib/utils";
import { DEFAULT_SHIFT_TIME_STEP } from "@/lib/talmo/shiftTimeStep";
import { isIntervalOnGrid, shiftDragRange, type DragMode, type ShiftInterval } from "./shift-drag";

type Gesture = {
  pointerId: number;
  mode: DragMode;
  origin: number;
  track: HTMLElement;
  minutesPerPixel: number;
  dragged: boolean;
};

export const timelineTime = (minutes: number) => minutes >= DAY_MINUTES ? `翌${fromMinutes(minutes)}` : fromMinutes(minutes);

export function DraggableShift({ range, axis, label, disabled, pending = false, step = DEFAULT_SHIFT_TIME_STEP, onEdit }: {
  range: ShiftInterval;
  axis: ShiftInterval;
  label: string;
  disabled: boolean;
  /** 公開済みの期間の未公開の下書き。公開中の勤務(濃い色)と見分けられるよう、点線の薄い色で出す */
  pending?: boolean;
  /** ドラッグの刻み(分)。店舗の「勤務時間の刻み」 */
  step?: number;
  onEdit: (times?: ShiftInterval, mode?: DragMode) => void;
}) {
  const gesture = useRef<Gesture | null>(null);
  const skipPointerClick = useRef(false);
  const [preview, setPreview] = useState<ShiftInterval>();
  const shown = preview ?? range;
  const span = axis.end - axis.start;
  const time = `${timelineTime(shown.start)}〜${timelineTime(shown.end)}`;
  // 刻み外の既存の勤務は、クリック・キーボードで編集画面を開く操作だけにする(ドラッグすると刻み外の時刻が増えるため)
  const draggable = isIntervalOnGrid(range, step);
  const position: CSSProperties = {
    insetInlineStart: `${((shown.start - axis.start) / span) * 100}%`,
    width: `${((shown.end - shown.start) / span) * 100}%`,
  };

  function begin(e: PointerEvent<HTMLButtonElement>) {
    if (!draggable || !e.isPrimary || e.button !== 0) return;
    skipPointerClick.current = false;
    const track = e.currentTarget.parentElement;
    if (!track) return;
    const bounds = track.getBoundingClientRect();
    if (!bounds.width) return;
    const edge = (e.target as HTMLElement).closest<HTMLElement>("[data-shift-edge]")?.dataset.shiftEdge;
    gesture.current = {
      pointerId: e.pointerId,
      mode: edge === "start" || edge === "end" ? edge : "move",
      origin: e.clientX - bounds.left,
      track,
      minutesPerPixel: span / bounds.width,
      dragged: false,
    };
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function proposed(e: PointerEvent<HTMLButtonElement>, active: Gesture) {
    const pixels = e.clientX - active.track.getBoundingClientRect().left - active.origin;
    if (Math.abs(pixels) >= 4) active.dragged = true;
    return active.dragged ? shiftDragRange(range, axis, active.mode, pixels * active.minutesPerPixel, step) : undefined;
  }

  function move(e: PointerEvent<HTMLButtonElement>) {
    const active = gesture.current;
    if (active?.pointerId === e.pointerId) setPreview(proposed(e, active));
  }

  function finish(e: PointerEvent<HTMLButtonElement>) {
    const active = gesture.current;
    if (!active || active.pointerId !== e.pointerId) return;
    const next = proposed(e, active);
    gesture.current = null;
    setPreview(undefined);
    skipPointerClick.current = active.dragged;
    if (next && (next.start !== range.start || next.end !== range.end)) onEdit(next, active.mode);
  }

  function cancel(pointerId: number) {
    if (gesture.current?.pointerId !== pointerId) return;
    skipPointerClick.current = true;
    gesture.current = null;
    setPreview(undefined);
  }

  return (
    <button type="button" style={position} disabled={disabled}
      className={cn("group absolute top-2.5 grid h-9 min-w-2 touch-none place-items-center overflow-hidden rounded-md text-xs font-semibold whitespace-nowrap select-none hover:brightness-110 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary", pending ? "border-2 border-dashed border-[#2f5fc4] bg-[#eaf0fc] text-[#15337a]" : "bg-primary text-primary-foreground", draggable ? "cursor-grab" : cn("cursor-pointer", !pending && "border border-dashed border-primary-foreground/70"), preview && "cursor-grabbing brightness-110")}
      aria-label={draggable ? `${label} ${time}` : `${label} ${time}（${step}分刻み外のためドラッグ不可。選ぶと編集画面で時刻を選び直せます）`}
      title={draggable ? time : `${time}　${step}分刻み外のためドラッグできません。クリックして編集してください。`}
      data-off-grid={draggable ? undefined : "true"}
      data-pending={pending ? "1" : undefined}
      data-testid="shift-edit"
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={(e) => cancel(e.pointerId)}
      onLostPointerCapture={(e) => cancel(e.pointerId)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && gesture.current) {
          e.preventDefault();
          cancel(gesture.current.pointerId);
        }
      }}
      onClick={(e) => {
        if (e.detail === 0 || !skipPointerClick.current) onEdit();
        skipPointerClick.current = false;
      }}>
      <span className="mx-[12%] max-w-full overflow-hidden px-px" aria-hidden="true">{time}{pending && " 未公開"}</span>
      <span data-shift-edge="start" aria-hidden="true" className="absolute inset-y-0 left-0 grid w-4 max-w-1/4 cursor-ew-resize place-items-center group-hover:bg-white/15">
        <span className="h-3.5 w-[3px] rounded-sm border-x border-current opacity-70" />
      </span>
      <span data-shift-edge="end" aria-hidden="true" className="absolute inset-y-0 right-0 grid w-4 max-w-1/4 cursor-ew-resize place-items-center group-hover:bg-white/15">
        <span className="h-3.5 w-[3px] rounded-sm border-x border-current opacity-70" />
      </span>
    </button>
  );
}

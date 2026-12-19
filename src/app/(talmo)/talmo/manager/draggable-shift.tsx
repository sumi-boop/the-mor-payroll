"use client";

import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { DAY_MINUTES, fromMinutes } from "@/lib/talmo/staffing";
import { cn } from "@/lib/utils";
import { shiftDragRange, type DragMode, type ShiftInterval } from "./shift-drag";

type Gesture = {
  pointerId: number;
  mode: DragMode;
  origin: number;
  track: HTMLElement;
  minutesPerPixel: number;
  dragged: boolean;
};

export const timelineTime = (minutes: number) => minutes >= DAY_MINUTES ? `翌${fromMinutes(minutes)}` : fromMinutes(minutes);

export function DraggableShift({ range, axis, label, disabled, onEdit }: {
  range: ShiftInterval;
  axis: ShiftInterval;
  label: string;
  disabled: boolean;
  onEdit: (times?: ShiftInterval, mode?: DragMode) => void;
}) {
  const gesture = useRef<Gesture | null>(null);
  const skipPointerClick = useRef(false);
  const [preview, setPreview] = useState<ShiftInterval>();
  const shown = preview ?? range;
  const span = axis.end - axis.start;
  const time = `${timelineTime(shown.start)}〜${timelineTime(shown.end)}`;
  const position: CSSProperties = {
    insetInlineStart: `${((shown.start - axis.start) / span) * 100}%`,
    width: `${((shown.end - shown.start) / span) * 100}%`,
  };

  function begin(e: PointerEvent<HTMLButtonElement>) {
    if (!e.isPrimary || e.button !== 0) return;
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
    return active.dragged ? shiftDragRange(range, axis, active.mode, pixels * active.minutesPerPixel) : undefined;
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
      className={cn("group absolute top-2.5 grid h-9 min-w-2 touch-none cursor-grab place-items-center overflow-hidden rounded-md bg-primary text-xs font-semibold whitespace-nowrap text-primary-foreground select-none hover:brightness-110 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary", preview && "cursor-grabbing brightness-110")}
      aria-label={`${label} ${time}`}
      title={time}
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
      <span className="mx-[12%] max-w-full overflow-hidden px-px" aria-hidden="true">{time}</span>
      <span data-shift-edge="start" aria-hidden="true" className="absolute inset-y-0 left-0 grid w-4 max-w-1/4 cursor-ew-resize place-items-center group-hover:bg-white/15">
        <span className="h-3.5 w-[3px] rounded-sm border-x border-current opacity-70" />
      </span>
      <span data-shift-edge="end" aria-hidden="true" className="absolute inset-y-0 right-0 grid w-4 max-w-1/4 cursor-ew-resize place-items-center group-hover:bg-white/15">
        <span className="h-3.5 w-[3px] rounded-sm border-x border-current opacity-70" />
      </span>
    </button>
  );
}

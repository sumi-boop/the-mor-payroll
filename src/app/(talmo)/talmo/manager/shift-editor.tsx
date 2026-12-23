"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { plannedWork, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { isValidDate, isValidTime, shiftInstants } from "@/lib/talmo/time";
import { DEFAULT_SHIFT_TIME_STEP, allOnShiftTimeGrid } from "@/lib/talmo/shiftTimeStep";
import { Field, StatusLine, api, dayLabel, hhmm, minutesLabel, selectCls, useAction } from "../kit";
import type { BoardView } from "./shift-views";
import { TimeSelect } from "./time-select";

export type ProposedTimes = { startTime: string; endTime: string; breakOffsetMinutes: number; source: "drag" | "preference" };
export type ShiftTarget = {
  employeeId: string;
  date: string;
  suggestedStart?: string;
  slot?: number;
  addSlot?: boolean;
  proposedTimes?: ProposedTimes;
};

function shiftFields(board: BoardView, target: ShiftTarget) {
  const existing = !target.addSlot ? board.assignments.find((a) => a.employeeId === target.employeeId && a.date === target.date && a.slot === (target.slot ?? 1)) : undefined;
  const preference = board.preferences.find((p) => p.employeeId === target.employeeId && p.date === target.date && p.kind === "work");
  // 刻みに合わない希望の時刻は、勤務の時刻として自動では入れない(丸めもしない)。参考として希望の表示に残す
  const step = board.shiftTimeStepMinutes ?? DEFAULT_SHIFT_TIME_STEP;
  const wish = preference && allOnShiftTimeGrid(step, preference.startTime, preference.endTime) ? preference : undefined;
  return {
    employeeId: target.employeeId,
    date: target.date,
    slot: existing?.slot,
    addSlot: target.addSlot,
    startTime: existing ? hhmm(existing.startAt) : target.suggestedStart ?? (target.addSlot ? "" : wish?.startTime ?? ""),
    endTime: existing ? hhmm(existing.endAt) : target.suggestedStart || target.addSlot ? "" : wish?.endTime ?? "",
    breakMinutes: existing?.plannedBreakMinutes?.toString() ?? "",
    breakStart: existing?.plannedBreakStartTime ?? "",
    reason: "",
    position: existing?.position ?? "",
  };
}

export function ShiftEditor({ board, periodId, target, onClose, onSaved }: {
  board: BoardView;
  periodId: string;
  target: ShiftTarget;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
}) {
  const [f, setF] = useState(() => shiftFields(board, target));
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const existing = board.assignments.find((a) => a.employeeId === f.employeeId && a.date === f.date && a.slot === f.slot);
  const preference = board.preferences.find((p) => p.employeeId === f.employeeId && p.date === f.date);
  const published = board.period.status === "published";
  const step = board.shiftTimeStepMinutes ?? DEFAULT_SHIFT_TIME_STEP;
  const wishOnGrid = !preference || allOnShiftTimeGrid(step, preference.startTime, preference.endTime);
  const plan = { plannedBreakMinutes: f.breakMinutes === "" ? null : Number(f.breakMinutes), plannedBreakStartTime: f.breakStart || null };
  const interval = isValidDate(f.date) && isValidTime(f.startTime) && isValidTime(f.endTime) ? shiftInstants(f.date, f.startTime, f.endTime) : null;
  const work = interval ? plannedWork(interval.startAt, interval.endAt, plan) : null;
  const shortage = work ? Math.max(0, statutoryBreakMinutes(work.workMinutes) - (plan.plannedBreakMinutes ?? 0)) : 0;

  function selectShift(next: ShiftTarget) {
    setF(shiftFields(board, next));
    setDeleting(false);
    act.setPhase("idle");
  }

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const { employeeId, date, startTime, endTime, reason, position } = f;
    if (published && !reason.trim()) {
      act.setMessage("公開後の変更には理由が必要です");
      act.setPhase("error");
      return;
    }
    const message = deleting ? "勤務を削除しました" : published ? "変更を保存し、従業員に通知しました" : "下書きを保存しました";
    const path = deleting ? "manager/assignments/delete" : "manager/assignments";
    const body = { periodId, employeeId, date, slot: f.slot, addSlot: f.addSlot, reason: reason.trim() || undefined, ...(deleting ? {} : { startTime, endTime, ...plan, position: position || null }) };
    setBusy(true);
    try {
      const result = await act.run(() => api(path, { method: "POST", body }), message);
      if (result.ok) {
        await onSaved(message);
        onClose();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="talmo-shift-editor w-[calc(100%-2rem)] gap-3 border-talmo-divider p-5 sm:p-6" data-testid="shift-editor">
        <DialogTitle className="text-foreground">{deleting ? "勤務を削除" : existing ? "勤務を編集" : "勤務を追加"}</DialogTitle>
        <DialogDescription>
          {deleting ? `${dayLabel(f.date)}の勤務を削除します。` : published ? "保存すると従業員に変更を通知します。" : "下書きは期間を公開するまで従業員に表示されません。"}
        </DialogDescription>
        <form onSubmit={save} className="space-y-4">
          {!deleting && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="スタッフ" htmlFor="sh-emp">
                  <select id="sh-emp" className={selectCls} value={f.employeeId} onChange={(e) => selectShift({ employeeId: e.target.value, date: f.date, addSlot: f.addSlot })} disabled={busy}>
                    {board.members.map((m) => <option key={m.employeeId} value={m.employeeId}>{m.name}{m.kind === "support" ? "（応援）" : ""}</option>)}
                    {!board.members.some((m) => m.employeeId === f.employeeId) && <option value={f.employeeId}>担当店舗から外れたスタッフ</option>}
                  </select>
                </Field>
                <Field label="日付" htmlFor="sh-date">
                  <Input id="sh-date" type="date" min={board.period.startDate} max={board.period.endDate} value={f.date} required disabled={busy} onChange={(e) => selectShift({ employeeId: f.employeeId, date: e.target.value, addSlot: f.addSlot })} />
                </Field>
              </div>
              {preference && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-talmo-leaf px-3 py-1.5 text-sm">
                  <span>
                    {preference.kind === "off" ? "休み希望" : `勤務希望 ${preference.startTime}〜${preference.endTime}`}
                    {preference.kind === "work" && !wishOnGrid && <span className="block text-xs text-warn-text" data-testid="shift-preference-off-grid">希望の時刻は{step}分刻みではないため、自動では入力しません。下で開始と終了を選んでください。</span>}
                  </span>
                  {preference.kind === "work" && wishOnGrid && preference.startTime && preference.endTime && (f.startTime !== preference.startTime || f.endTime !== preference.endTime) &&
                    <Button type="button" variant="ghost" className="min-h-11 px-2 text-primary" disabled={busy} onClick={() => setF({ ...f, startTime: preference.startTime!, endTime: preference.endTime! })}>希望時間を使う</Button>}
                </div>
              )}
              {board.patterns.length > 0 && (
                <Field label="勤務パターン" htmlFor="sh-pattern">
                  <select id="sh-pattern" value="" className={selectCls} disabled={busy} onChange={(e) => {
                    const pattern = board.patterns.find((item) => item.name === e.target.value);
                    if (pattern) setF({ ...f, startTime: pattern.startTime, endTime: pattern.endTime,
                      breakMinutes: pattern.breakMinutes?.toString() ?? "", breakStart: pattern.breakStartTime ?? "" });
                  }}>
                    <option value="">パターンから入力する</option>
                    {board.patterns.map((pattern) => {
                      // 刻み外のパターンは丸めずに選べなくする(時刻は設定画面で直す)
                      const usable = allOnShiftTimeGrid(step, pattern.startTime, pattern.endTime);
                      return <option key={pattern.name} value={pattern.name} disabled={!usable}>{pattern.name} {pattern.startTime}〜{pattern.endTime}{usable ? "" : `（${step}分刻み外・設定で修正）`}</option>;
                    })}
                  </select>
                </Field>
              )}
              {(board.positions.length > 0 || f.position) && (
                <Field label="持ち場" htmlFor="sh-position">
                  <select id="sh-position" className={selectCls} value={f.position} disabled={busy} onChange={(e) => setF({ ...f, position: e.target.value })}>
                    <option value="">指定なし</option>
                    {board.positions.map((name) => <option key={name} value={name}>{name}</option>)}
                    {f.position && !board.positions.includes(f.position) && <option value={f.position}>{f.position}（以前の設定）</option>}
                  </select>
                </Field>
              )}
              <div className="grid grid-cols-2 gap-3">
                <Field label="開始" htmlFor="sh-start">
                  <TimeSelect id="sh-start" value={f.startTime} step={step} keep={existing ? hhmm(existing.startAt) : null} onChange={(startTime) => setF({ ...f, startTime })} required disabled={busy} />
                </Field>
                <Field label="終了" htmlFor="sh-end">
                  <TimeSelect id="sh-end" value={f.endTime} step={step} keep={existing ? hhmm(existing.endAt) : null} onChange={(endTime) => setF({ ...f, endTime })} required disabled={busy} />
                </Field>
              </div>
              {interval && f.endTime <= f.startTime && <p className="text-xs text-muted-foreground">終了は翌日です。</p>}
              <div className="grid grid-cols-2 gap-3">
                <Field label="予定休憩（分・任意）" htmlFor="sh-break">
                  <Input id="sh-break" type="number" inputMode="numeric" min={0} max={1439} placeholder="未設定" value={f.breakMinutes} disabled={busy}
                    onChange={(e) => setF({ ...f, breakMinutes: e.target.value, breakStart: Number(e.target.value) > 0 ? f.breakStart : "" })} />
                </Field>
                <Field label="休憩開始（任意）" htmlFor="sh-break-start">
                  <Input id="sh-break-start" type="time" value={f.breakStart} disabled={busy || Number(f.breakMinutes) <= 0} onChange={(e) => setF({ ...f, breakStart: e.target.value })} />
                </Field>
              </div>
              <div className="text-sm" aria-live="polite">
                {work && <p>予定実働 <strong className="tabular-nums">{minutesLabel(work.workMinutes)}</strong>{shortage > 0 && <span className="ml-2 font-medium text-warn-text">休憩が最低{shortage}分不足</span>}</p>}
                {interval && !work && <p className="text-xs text-muted-foreground">{f.breakMinutes === "" ? "休憩なしの場合は0分と入力してください。" : "休憩が勤務の途中に収まるか確認してください。"}</p>}
              </div>
            </>
          )}
          {published && <Field label="変更理由（必須）" htmlFor="sh-reason"><Input id="sh-reason" value={f.reason} maxLength={200} disabled={busy} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>}
          <StatusLine phase={act.phase} message={act.message} />
          <DialogFooter className="border-t border-talmo-divider pt-3">
            {existing && !deleting && <Button type="button" variant="ghost" className="mr-auto min-h-11 text-error-text" disabled={busy} onClick={() => { setDeleting(true); act.setPhase("idle"); }}>削除</Button>}
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => deleting ? setDeleting(false) : onClose()}>{deleting ? "戻る" : "キャンセル"}</Button>
            <Button type="submit" className="min-h-11" variant={deleting ? "destructive" : "default"} disabled={busy}>{deleting ? "削除する" : published ? "保存して通知" : "下書きを保存"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

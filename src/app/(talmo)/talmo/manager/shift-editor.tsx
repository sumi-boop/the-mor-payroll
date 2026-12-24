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
import type { LegalHolidays } from "./use-legal-holidays";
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

export function ShiftEditor({ board, periodId, storeId, target, onClose, onSaved, holidays, onHolidaySaved }: {
  board: BoardView;
  /** 作成済みのシフト表の期間ID。空ならまだ作られていない(保存すると、店舗と日付から作られる) */
  periodId: string;
  storeId: string;
  target: ShiftTarget;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
  /** 法定休日の一覧と指定(シフト表の行・下の指定欄と共有)。渡されたときだけ「法定休日」の選択を出す */
  holidays?: LegalHolidays;
  /** 法定休日を指定して閉じるとき、シフト表で選んでいる日をその日にそろえる */
  onHolidaySaved?: (date: string) => void;
}) {
  const [f, setF] = useState(() => shiftFields(board, target));
  const [mode, setMode] = useState<"shift" | "holiday">("shift");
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

  // 法定休日の指定(その日に勤務が無いスタッフだけ。勤務の保存とは別の操作で、明示的に送信したときだけ指定する)
  const holidayMode = mode === "holiday" && !deleting && !!holidays;
  const employeeName = board.members.find((m) => m.employeeId === f.employeeId)?.name ?? "スタッフ";
  const dayHasShift = board.assignments.some((a) => a.employeeId === f.employeeId && a.date === f.date);
  const alreadyMarked = !!holidays?.ready && holidays.isMarked(f.employeeId, f.date);
  const holidayEditable = !!holidays?.ready && holidays.isMember(f.employeeId) && holidays.canEdit(f.employeeId);
  const dateValid = isValidDate(f.date);
  const inPeriod = dateValid && f.date >= board.period.startDate && f.date <= board.period.endDate;
  const holidayBlock = !dateValid ? "日付を正しく選んでください"
    : !inPeriod ? "シフト期間外の日付は指定できません"
    : holidays?.loadError ? `法定休日の情報の読み込みに失敗しました: ${holidays.loadError}`
    : !holidays?.ready ? "法定休日の情報を読み込み中です"
    : !holidayEditable ? "主な所属店舗の店長か給与担当が指定します"
    : alreadyMarked ? "この日は既に法定休日に指定されています"
    : dayHasShift ? "この日は勤務が入っているため指定できません。勤務を外してから指定してください" : "";

  async function saveHoliday() {
    if (!holidays || busy || holidayBlock || !dateValid || !inPeriod) return;
    setBusy(true);
    try {
      const result = await holidays.set({ employeeId: f.employeeId, name: employeeName, date: f.date, legal: true, from: "row" });
      if (!result) return;
      if (result.ok) {
        onHolidaySaved?.(f.date);
        onClose();
      } else {
        act.setMessage(`失敗: ${result.error}`);
        act.setPhase("error");
      }
    } finally {
      setBusy(false);
    }
  }

  // 公開済みの期間で、公開中ではない枠(新しい枠・未公開の下書き)の保存は、既定が「下書きのまま」。公開・通知は明示的に押したときだけ
  const pendingSlot = published && (!existing || existing.isDraft);
  const publishLabel = existing?.isDraft ? "確定して公開・通知" : "保存して通知";

  function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submit(pendingSlot ? "draft" : "publish");
  }

  async function submit(intent: "draft" | "publish") {
    if (busy) return;
    if (holidayMode) return void saveHoliday();
    const { employeeId, date, startTime, endTime, reason, position } = f;
    const asDraft = published && !deleting && intent === "draft";
    const message = deleting ? (existing?.isDraft ? "未公開の下書きを削除しました(通知はしていません)" : "勤務を削除しました")
      : asDraft ? "未公開の下書きとして保存しました(従業員には見えません・通知なし)"
      : published ? "変更を保存し、従業員に通知しました" : "下書きを保存しました";
    const path = deleting ? "manager/assignments/delete" : "manager/assignments";
    const body = {
      ...(periodId ? { periodId } : {}), storeId, employeeId, date, slot: f.slot, addSlot: f.addSlot, reason: reason.trim() || undefined,
      // 公開済みの期間で見ていた状態(下書きか公開中か)を送り、同時に確定・変更されていれば失敗させる
      ...(published && existing ? { expectedDraft: !!existing.isDraft } : {}),
      // 新しい枠・下書きの枠は、公開するときだけ draft:false を明示する(省略すると非公開のまま)
      ...(deleting ? {} : { startTime, endTime, ...plan, position: position || null, ...(pendingSlot ? { draft: asDraft } : {}) }),
    };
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
        <DialogTitle className="text-foreground">{deleting ? (existing?.isDraft ? "未公開の下書きを削除" : "勤務を削除") : holidayMode ? "法定休日を指定" : existing?.isDraft ? "未公開の下書きを編集" : existing ? "勤務を編集" : "勤務を追加"}</DialogTitle>
        <DialogDescription>
          {deleting ? (existing?.isDraft ? `${dayLabel(f.date)}の未公開の下書きを削除します。公開中の勤務と従業員には影響しません。` : `${dayLabel(f.date)}の勤務を削除します。`)
            : holidayMode ? "スタッフと日付を選んで、法定休日に指定します。"
            : pendingSlot ? "「下書きとして保存」は従業員に表示・通知されません。公開するときは「" + publishLabel + "」を押します。"
            : published ? "保存すると従業員に変更を通知します。" : "下書きは期間を公開するまで従業員に表示されません。"}
        </DialogDescription>
        <form onSubmit={save} className="space-y-4">
          {!deleting && (
            <>
              {holidays && (
                <fieldset className="flex flex-wrap gap-x-5 gap-y-1" disabled={busy}>
                  <legend className="mb-1 text-sm font-medium">登録する内容</legend>
                  {([["shift", "勤務"], ["holiday", "法定休日"]] as const).map(([value, label]) => (
                    <label key={value} className="flex min-h-11 items-center gap-2 text-sm">
                      <input type="radio" name="sh-mode" value={value} checked={mode === value} className="size-4 accent-primary"
                        onChange={() => { setMode(value); act.setPhase("idle"); }} />
                      {label}
                    </label>
                  ))}
                </fieldset>
              )}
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
              {!holidayMode && preference && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-talmo-leaf px-3 py-1.5 text-sm">
                  <span>
                    {preference.kind === "off" ? "休み希望" : `勤務希望 ${preference.startTime}〜${preference.endTime}`}
                    {preference.kind === "work" && !wishOnGrid && <span className="block text-xs text-warn-text" data-testid="shift-preference-off-grid">希望の時刻は{step}分刻みではないため、自動では入力しません。下で開始と終了を選んでください。</span>}
                  </span>
                  {preference.kind === "work" && wishOnGrid && preference.startTime && preference.endTime && (f.startTime !== preference.startTime || f.endTime !== preference.endTime) &&
                    <Button type="button" variant="ghost" className="min-h-11 px-2 text-primary" disabled={busy} onClick={() => setF({ ...f, startTime: preference.startTime!, endTime: preference.endTime! })}>希望時間を使う</Button>}
                </div>
              )}
              {holidayMode && (
                <div className="space-y-1 rounded-md border border-talmo-divider px-3 py-2 text-sm" data-testid="holiday-mode-info">
                  <p>{employeeName}の{dayLabel(f.date)}を法定休日にします。勤務は作成されません。</p>
                  {holidayBlock ? <p className="font-medium text-warn-text" role="note">{holidayBlock}</p>
                    : <p className="text-xs text-muted-foreground">従業員への通知はありません。取り消しはシフト表の行か「法定休日をまとめて指定」から行えます。</p>}
                  {holidays?.data && !holidays.data.payrollApplies && <p className="text-xs text-warn-text">給与計算ルールが「従業員ごとにシフトで指定」になるまで、指定は給与に反映されません(指定は保存されます)。</p>}
                </div>
              )}
              {!holidayMode && alreadyMarked && (
                <p className="rounded-md bg-talmo-leaf px-3 py-1.5 text-sm" role="note" data-testid="shift-marked-note">この日は法定休日に指定されています。勤務を保存すると、休日勤務として記録されます。</p>
              )}
              {!holidayMode && board.patterns.length > 0 && (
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
              {!holidayMode && (board.positions.length > 0 || f.position) && (
                <Field label="持ち場" htmlFor="sh-position">
                  <select id="sh-position" className={selectCls} value={f.position} disabled={busy} onChange={(e) => setF({ ...f, position: e.target.value })}>
                    <option value="">指定なし</option>
                    {board.positions.map((name) => <option key={name} value={name}>{name}</option>)}
                    {f.position && !board.positions.includes(f.position) && <option value={f.position}>{f.position}（以前の設定）</option>}
                  </select>
                </Field>
              )}
              {!holidayMode && (
                <>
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
            </>
          )}
          {published && !holidayMode && <Field label="変更理由（任意）" htmlFor="sh-reason"><Input id="sh-reason" value={f.reason} maxLength={200} disabled={busy} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>}
          <StatusLine phase={act.phase} message={act.message} />
          <DialogFooter className="border-t border-talmo-divider pt-3">
            {existing && !deleting && !holidayMode && <Button type="button" variant="ghost" className="mr-auto min-h-11 text-error-text" disabled={busy} onClick={() => { setDeleting(true); act.setPhase("idle"); }}>削除</Button>}
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => deleting ? setDeleting(false) : onClose()}>{deleting ? "戻る" : "キャンセル"}</Button>
            {pendingSlot && !deleting && !holidayMode && (
              <Button type="button" variant="outline" className="min-h-11" disabled={busy} data-testid="shift-save-publish" onClick={(e) => { if (e.currentTarget.form?.reportValidity()) void submit("publish"); }}>{publishLabel}</Button>
            )}
            <Button type="submit" className="min-h-11" variant={deleting ? "destructive" : "default"} disabled={busy || (holidayMode && !!holidayBlock)} data-testid="shift-save">{deleting ? "削除する" : holidayMode ? "法定休日にする" : pendingSlot ? "下書きとして保存" : published ? "保存して通知" : "下書きを保存"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

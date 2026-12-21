"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { slotPunchLabels, slotPunchTypes, type SlotEdit, type SlotPunchType } from "@/lib/talmo/slotPunch";
import { formatJstLocal } from "@/lib/talmo/time";
import { SlotPunchDetails } from "../slot-punch-details";
import { Field, Section, StateBadge, StatusLine, api, dayLabel, hhmm, jstDay, selectCls, textareaCls, todayJst, useAction } from "../kit";

type Store = { id: string; name: string };
type Correction = { id: string; workDate: string; reason: string; status: string; decisionNote: string | null; slotEdit: SlotEdit | null };
type SlotContext = { closed: boolean; dailyCorrection: boolean; slotCorrection: boolean; slots: {
  id: string; startAt: string; endAt: string; pending: boolean;
  punches: { id: string; type: string; occurredAt: string }[];
}[] };
type Edit = { type: SlotPunchType; occurredAt: string; replaces: string | null };
const newEdit = (): Edit => ({ type: "clock_out", occurredAt: "", replaces: null });

export function CorrectionPanel() {
  const [stores, setStores] = useState<Store[]>([]);
  const [list, setList] = useState<Correction[]>([]);
  const [f, setF] = useState({ storeId: "", workDate: todayJst(), clockIn: "", clockOut: "", breakMinutes: "", reason: "" });
  const [context, setContext] = useState<SlotContext | null>(null);
  const [slotId, setSlotId] = useState("");
  const [edits, setEdits] = useState<Edit[]>(() => [newEdit()]);
  const [slotError, setSlotError] = useState("");
  const [revision, setRevision] = useState(0);
  const { storeId, workDate } = f;
  const act = useAction();
  const selectedSlot = context?.slots.find((slot) => slot.id === slotId);
  const requireSlot = !!context && (context.slots.length > 1 || context.slotCorrection);
  const showSlots = !!context && !context.closed && !context.dailyCorrection && context.slots.length > 0;
  const locked = !context || (!!slotId && (!showSlots || !selectedSlot || selectedSlot.pending)) || (requireSlot && !selectedSlot);
  useEffect(() => {
    if (!storeId || !workDate) return;
    let active = true;
    void api<SlotContext>(`employee/correction-slots?storeId=${encodeURIComponent(storeId)}&workDate=${encodeURIComponent(workDate)}`).then((result) => {
      if (!active) return;
      setContext(result.ok ? result.data : null);
      setSlotError(result.ok ? "" : result.error);
    });
    return () => { active = false; };
  }, [storeId, workDate, revision]);
  const load = useCallback(async () => {
    const [s, c] = await Promise.all([api<{ stores: Store[] }>("employee/punch"), api<Correction[]>("employee/corrections")]);
    if (s.ok) {
      setStores(s.data.stores);
      setF((cur) => ({ ...cur, storeId: cur.storeId || s.data.stores[0]?.id || "" }));
    }
    if (c.ok) setList(c.data);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  const set = (patch: Partial<typeof f>) => {
    if ((patch.storeId !== undefined && patch.storeId !== f.storeId) || (patch.workDate !== undefined && patch.workDate !== f.workDate)) {
      setContext(null);
      setSlotError("");
      setSlotId("");
      setEdits([newEdit()]);
    }
    setF((cur) => ({ ...cur, ...patch }));
    act.markUnsaved();
  };
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (locked) return;
    const r = await act.run(
      () => api(slotId ? "employee/correction-slots" : "employee/corrections", { method: "POST", body: {
        storeId: f.storeId, workDate: f.workDate, reason: f.reason,
        ...(slotId ? { shiftSlotId: slotId, edits } : { clockIn: f.clockIn || null, clockOut: f.clockOut || null, breakMinutes: f.breakMinutes === "" ? null : Number(f.breakMinutes) }),
      } }),
      "申請しました(確認待ち)"
    );
    if (r.ok) {
      setF((cur) => ({ ...cur, reason: "", clockIn: "", clockOut: "", breakMinutes: "" }));
      setEdits([newEdit()]);
      setRevision((value) => value + 1);
      await load();
    } else if (r.status === 409) {
      setRevision((value) => value + 1);
    }
  }
  return (
    <>
      <Section title="打刻の修正申請">
        <form onSubmit={submit}>
          <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2" disabled={act.phase === "saving"}>
            <Field label="店舗" htmlFor="fix-store">
              <select id="fix-store" className={selectCls} value={f.storeId} onChange={(e) => set({ storeId: e.target.value })}>
                {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </Field>
            <Field label="対象日(出勤した日)" htmlFor="fix-date"><Input id="fix-date" type="date" value={f.workDate} onChange={(e) => set({ workDate: e.target.value })} required /></Field>
            {slotError && <p role="alert" className="sm:col-span-2 text-sm text-error-text">{slotError} <button type="button" className="underline" onClick={() => setRevision((value) => value + 1)}>再読み込み</button></p>}
            {!context && !slotError && storeId && <p role="status" className="sm:col-span-2 text-sm">勤務枠を確認中…</p>}
            {showSlots && (
              <Field label="対象の勤務枠" htmlFor="fix-slot" className="sm:col-span-2">
                <select id="fix-slot" value={slotId} className={selectCls} onChange={(e) => { setSlotId(e.target.value); setEdits([newEdit()]); act.markUnsaved(); }}>
                  <option value="">{requireSlot ? "勤務枠を選択" : "日単位で修正"}</option>
                  {context.slots.map((slot) => <option key={slot.id} value={slot.id}>{hhmm(slot.startAt)}〜{jstDay(slot.endAt) > workDate ? "翌" : ""}{hhmm(slot.endAt)}{slot.pending ? "（確認待ち）" : ""}</option>)}
                </select>
              </Field>
            )}
            {context?.closed && requireSlot && <p className="text-sm text-warn-text sm:col-span-2">この日の勤怠は締め済みです。店長へ連絡してください。</p>}
            {context?.dailyCorrection && requireSlot && <p className="text-sm text-warn-text sm:col-span-2">この日には日単位の修正があります。店長へ確認してください。</p>}
            {selectedSlot?.pending && <p className="text-sm text-muted-foreground sm:col-span-2">この勤務枠の申請は店長の確認待ちです。</p>}
            {selectedSlot && showSlots && !selectedSlot.pending && (
              <div className="space-y-3 sm:col-span-2">
                {edits.map((edit, index) => {
                  const previous = selectedSlot.punches.filter((punch) => punch.type === edit.type);
                  function update(patch: Partial<Edit>) {
                    setEdits((current) => current.map((row, i) => i === index ? { ...row, ...patch } : row));
                    act.markUnsaved();
                  }
                  return (
                    <div key={index} className="grid gap-2 rounded-md border border-talmo-divider p-3 sm:grid-cols-2">
                      <Field label="打刻の種類" htmlFor={`slot-punch-type-${index}`}>
                        <select id={`slot-punch-type-${index}`} className={selectCls} value={edit.type} onChange={(e) => update({ type: e.target.value as SlotPunchType, replaces: null, occurredAt: "" })}>
                          {slotPunchTypes.map((type) => <option key={type} value={type}>{slotPunchLabels[type]}</option>)}
                        </select>
                      </Field>
                      <Field label="修正する打刻" htmlFor={`slot-punch-replaces-${index}`}>
                        <select id={`slot-punch-replaces-${index}`} className={selectCls} value={edit.replaces ?? ""} onChange={(e) => {
                          const original = previous.find((punch) => punch.id === e.target.value);
                          update({ replaces: original?.id ?? null, occurredAt: original ? formatJstLocal(new Date(original.occurredAt)) : "" });
                        }}>
                          <option value="">打刻漏れとして追加</option>
                          {previous.map((punch) => <option key={punch.id} value={punch.id}>{dayLabel(jstDay(punch.occurredAt))} {hhmm(punch.occurredAt)}</option>)}
                        </select>
                      </Field>
                      <Field label="正しい日時" htmlFor={`slot-punch-time-${index}`}>
                        <Input id={`slot-punch-time-${index}`} type="datetime-local" required value={edit.occurredAt} onChange={(e) => update({ occurredAt: e.target.value })} />
                      </Field>
                      {edits.length > 1 && <Button type="button" variant="ghost" className="justify-self-start self-end" onClick={() => {
                        setEdits((current) => current.filter((_, i) => i !== index)); act.markUnsaved();
                      }}>この修正を削除</Button>}
                    </div>
                  );
                })}
                <Button type="button" variant="outline" disabled={edits.length >= 8} onClick={() => {
                  setEdits((current) => [...current, newEdit()]); act.markUnsaved();
                }}>修正する打刻を追加</Button>
              </div>
            )}
            {(!requireSlot && !selectedSlot) && <>
              <Field label="正しい出勤日時" htmlFor="fix-in"><Input id="fix-in" type="datetime-local" value={f.clockIn} onChange={(e) => set({ clockIn: e.target.value })} /></Field>
              <Field label="正しい退勤日時(日またぎは翌日の日付)" htmlFor="fix-out"><Input id="fix-out" type="datetime-local" value={f.clockOut} onChange={(e) => set({ clockOut: e.target.value })} /></Field>
              <Field label="休憩(分)" htmlFor="fix-break"><Input id="fix-break" type="number" min={0} max={480} inputMode="numeric" value={f.breakMinutes} onChange={(e) => set({ breakMinutes: e.target.value })} /></Field>
            </>}
            <Field label="理由(必須)" htmlFor="fix-reason" className="sm:col-span-2">
              <textarea id="fix-reason" className={textareaCls} maxLength={200} required value={f.reason} onChange={(e) => set({ reason: e.target.value })} />
            </Field>
            <div className="sm:col-span-2">
              <Button type="submit" className="h-12 w-full sm:w-auto" disabled={locked || act.phase === "saving"}>申請する</Button>
              <StatusLine phase={act.phase} message={act.message} />
            </div>
          </fieldset>
        </form>
      </Section>
      <Section title="申請履歴">
        {list.length === 0 ? <p className="text-sm text-muted-foreground">申請はありません</p> : (
          <ul className="flex flex-col gap-2">
            {list.map((c) => (
              <li key={c.id} className="rounded-md border border-border p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">{dayLabel(c.workDate)}</span>
                  <StateBadge kind={c.status === "approved" ? "ok" : c.status === "rejected" ? "error" : "warn"}>
                    {c.status === "approved" ? "承認" : c.status === "rejected" ? "却下" : "確認待ち"}
                  </StateBadge>
                </div>
                {c.slotEdit && <SlotPunchDetails edit={c.slotEdit} />}
                <p className="mt-1 break-words text-muted-foreground">理由 {c.reason}</p>
                {c.decisionNote && <p className="mt-1 break-words">店長コメント {c.decisionNote}</p>}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

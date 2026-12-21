"use client";

import { useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { StaffingSlot } from "@/lib/talmo/staffing";
import { WEEKDAY_LABELS } from "@/lib/talmo/staffing";
import type { PositionRow } from "@/lib/talmo/shiftPositions";
import { Field, Section, StatusLine, api, selectCls, useAction } from "../kit";

type EditableRow = Omit<PositionRow, "headcount"> & { id: number; headcount: string };
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function PositionStaffingEditor({ storeId, positions, onSaved }: {
  storeId: string;
  positions: { name: string; slots: StaffingSlot[] }[];
  onSaved: () => Promise<void>;
}) {
  const [rows, setRows] = useState<EditableRow[]>(() => positions.flatMap(({ name, slots }) =>
    slots.length ? slots.map((s) => ({ ...s, name, headcount: String(s.headcount) }))
      : [{ name, weekday: 1, startTime: "09:00", endTime: "18:00", headcount: "0" }],
  ).map((row, id) => ({ ...row, id })));
  const nextId = useRef(rows.length);
  const act = useAction();
  const saving = act.phase === "saving";
  const update = (id: number, patch: Partial<EditableRow>) => {
    setRows((current) => current.map((row) => row.id === id ? { ...row, ...patch } : row));
    act.markUnsaved();
  };

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const input = rows.map(({ name, weekday, startTime, endTime, headcount }) => ({ name, weekday, startTime, endTime, headcount: Number(headcount) }));
    const result = await act.run(() => api("manager/position-staffing", { method: "POST", body: { storeId, rows: input } }), "持ち場別の必要人数を保存しました");
    if (result.ok) await onSaved();
  }

  return (
    <Section title="持ち場別の必要人数">
      <p className="mb-3 text-sm text-muted-foreground">ホールやキッチンなどの持ち場ごとに、曜日と時間帯の人数を設定できます。人数0で登録すると、勤務への持ち場の割り当てだけに使えます。</p>
      <form onSubmit={save}>
        <fieldset disabled={saving} className="divide-y divide-talmo-divider">
          {rows.map((row) => (
            <div key={row.id} className="grid grid-cols-2 items-end gap-2 py-3 sm:grid-cols-[1.3fr_auto_1fr_1fr_1fr_auto]">
              <Field label="持ち場" htmlFor={`pos-name-${row.id}`}><Input id={`pos-name-${row.id}`} required maxLength={24} value={row.name} placeholder="例　ホール" onChange={(e) => update(row.id, { name: e.target.value })} /></Field>
              <Field label="曜日" htmlFor={`pos-day-${row.id}`}>
                <select id={`pos-day-${row.id}`} className={selectCls} value={row.weekday} onChange={(e) => update(row.id, { weekday: Number(e.target.value) })}>
                  {DAY_ORDER.map((i) => <option key={i} value={i}>{WEEKDAY_LABELS[i]}曜</option>)}
                </select>
              </Field>
              <Field label="開始" htmlFor={`pos-start-${row.id}`}><Input id={`pos-start-${row.id}`} type="time" required value={row.startTime} onChange={(e) => update(row.id, { startTime: e.target.value })} /></Field>
              <Field label="終了" htmlFor={`pos-end-${row.id}`}><Input id={`pos-end-${row.id}`} type="time" required value={row.endTime} onChange={(e) => update(row.id, { endTime: e.target.value })} /></Field>
              <Field label="必要人数" htmlFor={`pos-count-${row.id}`}><Input id={`pos-count-${row.id}`} type="number" required min={0} max={99} step={1} value={row.headcount} onChange={(e) => update(row.id, { headcount: e.target.value })} /></Field>
              <Button type="button" variant="ghost" aria-label={`${row.name || "編集中の持ち場"}の設定を削除`}
                onClick={() => { setRows((current) => current.filter((r) => r.id !== row.id)); act.markUnsaved(); }}><X aria-hidden="true" /></Button>
            </div>
          ))}
        </fieldset>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={saving || rows.length >= 100}
            onClick={() => {
              const id = nextId.current++;
              setRows((current) => [...current, { id, name: "", weekday: 1, startTime: "09:00", endTime: "18:00", headcount: "1" }]);
              act.markUnsaved();
            }}><Plus aria-hidden="true" />時間帯と持ち場を追加</Button>
          <Button type="submit" className="min-h-11" disabled={saving}>持ち場別の人数を保存</Button>
        </div>
        <StatusLine phase={act.phase} message={act.message} />
      </form>
    </Section>
  );
}

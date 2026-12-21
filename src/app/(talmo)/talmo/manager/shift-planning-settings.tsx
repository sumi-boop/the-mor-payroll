"use client";

import { useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ShiftPattern } from "@/lib/talmo/shiftPatterns";
import { Field, Section, StatusLine, api, useAction } from "../kit";

type PlanningSettings = { patterns: ShiftPattern[]; planningHourlyRate: number | null; planningDailyBudget: number | null };
type PatternRow = ShiftPattern & { key: number };

export function ShiftPlanningSettings({ storeId, current, onSaved }: {
  storeId: string;
  current: PlanningSettings;
  onSaved: () => Promise<void>;
}) {
  const [rows, setRows] = useState<PatternRow[]>(() => current.patterns.map((p, key) => ({ ...p, key })));
  const nextKey = useRef(current.patterns.length);
  const [rate, setRate] = useState(current.planningHourlyRate?.toString() ?? "");
  const [budget, setBudget] = useState(current.planningDailyBudget?.toString() ?? "");
  const act = useAction();
  const saving = act.phase === "saving";

  function update(key: number, changes: Partial<ShiftPattern>) {
    setRows((all) => all.map((row) => row.key === key ? { ...row, ...changes } : row));
    act.markUnsaved();
  }

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const patterns = rows.map(({ key: _key, ...row }) => { void _key; return row; });
    const result = await act.run(() => api("manager/shift-planning", {
      method: "POST",
      body: { storeId, patterns, hourlyRate: rate === "" ? null : Number(rate), dailyBudget: budget === "" ? null : Number(budget) },
    }), "勤務パターンと予算を保存しました");
    if (result.ok) await onSaved();
  }

  return (
    <form onSubmit={save} className="space-y-6">
      <fieldset disabled={saving} className="space-y-6">
        <Section title="勤務パターン">
          <div className="divide-y divide-talmo-divider">
            {rows.map((row) => (
              <div key={row.key} className="grid grid-cols-2 items-end gap-2 py-3 sm:grid-cols-[1.3fr_1fr_1fr_1fr_1fr_auto]">
                <Field label="名前" htmlFor={`pattern-name-${row.key}`} className="col-span-2 sm:col-span-1">
                  <Input id={`pattern-name-${row.key}`} value={row.name} required maxLength={24} placeholder="例　早番" onChange={(e) => update(row.key, { name: e.target.value })} />
                </Field>
                <Field label="開始" htmlFor={`pattern-start-${row.key}`}>
                  <Input id={`pattern-start-${row.key}`} type="time" required value={row.startTime} onChange={(e) => update(row.key, { startTime: e.target.value })} />
                </Field>
                <Field label="終了" htmlFor={`pattern-end-${row.key}`}>
                  <Input id={`pattern-end-${row.key}`} type="time" required value={row.endTime} onChange={(e) => update(row.key, { endTime: e.target.value })} />
                </Field>
                <Field label="休憩分数" htmlFor={`pattern-break-${row.key}`}>
                  <Input id={`pattern-break-${row.key}`} type="number" min={0} max={1439} value={row.breakMinutes ?? ""}
                    onChange={(e) => { const minutes = e.target.value === "" ? null : Number(e.target.value); update(row.key, { breakMinutes: minutes, breakStartTime: minutes ? row.breakStartTime : null }); }} />
                </Field>
                <Field label="休憩開始" htmlFor={`pattern-break-start-${row.key}`}>
                  <Input id={`pattern-break-start-${row.key}`} type="time" disabled={!row.breakMinutes} value={row.breakStartTime ?? ""} onChange={(e) => update(row.key, { breakStartTime: e.target.value || null })} />
                </Field>
                <Button type="button" variant="ghost" aria-label={`${row.name || "編集中の勤務パターン"}を削除`}
                  onClick={() => { setRows((all) => all.filter((p) => p.key !== row.key)); act.markUnsaved(); }}><X aria-hidden="true" /></Button>
              </div>
            ))}
          </div>
          <Button type="button" variant="outline" className="mt-2 min-h-11" disabled={rows.length >= 24}
            onClick={() => {
              const key = nextKey.current++;
              setRows((all) => [...all, { key, name: "", startTime: "", endTime: "", breakMinutes: null, breakStartTime: null }]);
              act.markUnsaved();
            }}><Plus aria-hidden="true" />パターンを追加</Button>
        </Section>
        <Section title="シフトの概算人件費">
          <p className="mb-3 text-sm text-muted-foreground">予定実働時間に店舗で設定した単価を掛けて、日別の予算と比較します。</p>
          <div className="grid max-w-lg gap-3 sm:grid-cols-2">
            <Field label="試算用の時給（円）" htmlFor="planning-rate"><Input id="planning-rate" type="number" min={0} max={100000} value={rate} onChange={(e) => { setRate(e.target.value); act.markUnsaved(); }} /></Field>
            <Field label="1日の予算（円）" htmlFor="planning-budget"><Input id="planning-budget" type="number" min={0} max={100000000} value={budget} onChange={(e) => { setBudget(e.target.value); act.markUnsaved(); }} /></Field>
          </div>
        </Section>
      </fieldset>
      <Button type="submit" className="min-h-11" disabled={saving}>保存する</Button>
      <StatusLine phase={act.phase} message={act.message} />
    </form>
  );
}

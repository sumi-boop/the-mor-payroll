"use client";

import { useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ShiftPattern } from "@/lib/talmo/shiftPatterns";
import { DEFAULT_SHIFT_TIME_STEP, SHIFT_TIME_STEPS, shiftTimeStepLabel } from "@/lib/talmo/shiftTimeStep";
import { Field, Section, StatusLine, api, selectCls, useAction } from "../kit";
import { TimeSelect } from "./time-select";

const UNSET = "unset";
type PlanningSettings = { patterns: ShiftPattern[]; planningHourlyRate: number | null; planningDailyBudget: number | null; shiftTimeStepMinutes?: number | null };
/** saved は保存済みの同名パターン。刻み外の保存済みの時刻は、選び直さなければそのまま保てる */
type PatternRow = ShiftPattern & { key: number; saved?: ShiftPattern };

export function ShiftPlanningSettings({ storeId, current, onSaved }: {
  storeId: string;
  current: PlanningSettings;
  onSaved: () => Promise<void>;
}) {
  const [rows, setRows] = useState<PatternRow[]>(() => current.patterns.map((p, key) => ({ ...p, key, saved: p })));
  // 未設定の店舗は15分で表示する。操作するまで(または既に設定済みでなければ)保存では送らず、従来どおりの扱いのままにする
  const [step, setStep] = useState<number>(current.shiftTimeStepMinutes ?? DEFAULT_SHIFT_TIME_STEP);
  const [stepChosen, setStepChosen] = useState(current.shiftTimeStepMinutes != null);
  const nextKey = useRef(current.patterns.length);
  const [rate, setRate] = useState(current.planningHourlyRate?.toString() ?? "");
  const [budget, setBudget] = useState(current.planningDailyBudget?.toString() ?? "");
  const act = useAction();
  const saving = act.phase === "saving";

  // 名前を変えたパターンは別のパターン扱い(サーバーも同名の保存済みパターンとだけ比べる)
  const savedOf = (row: PatternRow) => row.saved?.name === row.name ? row.saved : undefined;

  function update(key: number, changes: Partial<ShiftPattern>) {
    setRows((all) => all.map((row) => row.key === key ? { ...row, ...changes } : row));
    act.markUnsaved();
  }

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const patterns = rows.map(({ key: _key, saved: _saved, ...row }) => { void _key; void _saved; return row; });
    const result = await act.run(() => api("manager/shift-planning", {
      method: "POST",
      body: { storeId, patterns, hourlyRate: rate === "" ? null : Number(rate), dailyBudget: budget === "" ? null : Number(budget), ...(stepChosen ? { shiftTimeStepMinutes: step } : {}) },
    }), "勤務パターンと予算を保存しました");
    if (result.ok) await onSaved();
  }

  return (
    <form onSubmit={save} className="space-y-6">
      <fieldset disabled={saving} className="space-y-6">
        <Section title="勤務時間の刻み">
          <p className="mb-3 text-sm text-muted-foreground">
            シフトと勤務パターンの開始・終了、時間軸のドラッグで選べる時刻の間隔です。休憩開始は対象外です。保存済みの勤務や従業員の希望は変更しません。
            {!stepChosen && "未設定の間は15分刻みで表示します。"}
          </p>
          <Field label="勤務時間の刻み" htmlFor="shift-time-step" className="max-w-48">
            <select id="shift-time-step" className={selectCls} value={stepChosen ? step : UNSET}
              onChange={(e) => { setStep(Number(e.target.value)); setStepChosen(true); act.markUnsaved(); }}>
              {!stepChosen && <option value={UNSET} disabled>未設定（{DEFAULT_SHIFT_TIME_STEP}分）</option>}
              {SHIFT_TIME_STEPS.map((minutes) => <option key={minutes} value={minutes}>{shiftTimeStepLabel(minutes)}</option>)}
            </select>
          </Field>
        </Section>
        <Section title="勤務パターン">
          <div className="divide-y divide-talmo-divider">
            {rows.map((row) => (
              <div key={row.key} className="grid grid-cols-2 items-end gap-2 py-3 sm:grid-cols-[1.3fr_1fr_1fr_1fr_1fr_auto]">
                <Field label="名前" htmlFor={`pattern-name-${row.key}`} className="col-span-2 sm:col-span-1">
                  <Input id={`pattern-name-${row.key}`} value={row.name} required maxLength={24} placeholder="例　早番" onChange={(e) => update(row.key, { name: e.target.value })} />
                </Field>
                <Field label="開始" htmlFor={`pattern-start-${row.key}`}>
                  <TimeSelect id={`pattern-start-${row.key}`} required value={row.startTime} step={step} keep={savedOf(row)?.startTime} onChange={(startTime) => update(row.key, { startTime })} />
                </Field>
                <Field label="終了" htmlFor={`pattern-end-${row.key}`}>
                  <TimeSelect id={`pattern-end-${row.key}`} required value={row.endTime} step={step} keep={savedOf(row)?.endTime} onChange={(endTime) => update(row.key, { endTime })} />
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

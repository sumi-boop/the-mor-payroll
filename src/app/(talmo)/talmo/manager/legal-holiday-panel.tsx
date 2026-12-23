"use client";

import { useCallback, useEffect, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Field, StateBadge, StatusLine, api, dayLabel, useAction } from "../kit";

type Data = {
  payrollApplies: boolean;
  members: { employeeId: string; canEdit: boolean }[];
  dates: { employeeId: string; date: string }[];
};

/**
 * スタッフごとに法定休日を指定する。日付は専用の日付選択で選ぶ(既定はシフト表で選んでいる日)。
 * 週によって曜日を変えられ、指定した日の勤務に休日割増が自動で付く。
 * 期間の最初・最後の週の休日が期間の外(例: 1月の期間の12/30)にあっても指定できるよう、選べる範囲は min〜max(期間の前後の週を含む)。
 */
export function LegalHolidayPanel({ storeId, defaultDate, min, max, members, onChanged }: {
  storeId: string; defaultDate: string; min: string; max: string;
  members: { employeeId: string; name: string }[];
  onChanged?: () => void;
}) {
  const [picked, setPicked] = useState(defaultDate);
  const date = picked >= min && picked <= max ? picked : defaultDate;
  const [data, setData] = useState<Data | null>(null);
  const [loadError, setLoadError] = useState("");
  const act = useAction();
  const load = useCallback(async () => {
    const r = await api<Data>(`manager/legal-holidays?storeId=${storeId}&from=${min}&to=${max}`);
    if (r.ok) setData(r.data);
    setLoadError(r.ok ? "" : r.error);
  }, [storeId, min, max]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function toggle(employeeId: string, name: string, legal: boolean) {
    const r = await act.run(
      () => api("manager/legal-holidays", { method: "POST", body: { storeId, employeeId, date, legal } }),
      legal ? `${name}の${dayLabel(date)}を法定休日に指定しました` : `${name}の${dayLabel(date)}の法定休日の指定を取り消しました`,
    );
    if (r.ok) { await load(); onChanged?.(); }
  }

  return (
    <section aria-labelledby="legal-holiday-title" className="mt-4 border-t border-talmo-divider pt-3">
      <h3 id="legal-holiday-title" className="text-sm font-semibold">法定休日の指定</h3>
      <p className="mt-1 text-xs text-muted-foreground">スタッフごと・日付ごとに指定します。指定した日(0:00〜24:00)に働いた分だけ、給与と明細に休日割増が自動で付きます。週に1日以上の指定が必要です。期間の前後の週の休日も選べます。</p>
      <Field label="法定休日にする日" htmlFor="legal-holiday-date" className="mt-2 max-w-60">
        <Input id="legal-holiday-date" type="date" min={min} max={max} value={date} onChange={(e) => { if (e.target.value) setPicked(e.target.value); }} />
      </Field>
      {data && !data.payrollApplies && (
        <p className="mt-1 text-xs text-warn-text" role="note">給与計算ルールが「従業員ごとにシフトで指定」になるまで、指定は給与に反映されません(指定は保存されます)。</p>
      )}
      {loadError && <p role="alert" className="mt-2 text-sm text-error-text">{loadError}</p>}
      {data && (
        <ul className="mt-2 divide-y divide-talmo-divider text-sm">
          {members.map((m) => {
            const info = data.members.find((x) => x.employeeId === m.employeeId);
            if (!info) return null;
            const mine = data.dates.filter((d) => d.employeeId === m.employeeId).map((d) => d.date);
            const marked = mine.includes(date);
            const id = `legal-holiday-${m.employeeId}`;
            return (
              <li key={m.employeeId} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                <div className="min-w-0">
                  <label htmlFor={id} className="flex min-h-11 items-center gap-2">
                    <Checkbox id={id} checked={marked} disabled={!info.canEdit || act.phase === "saving"} aria-label={`${m.name}の${dayLabel(date)}を法定休日にする`} onCheckedChange={(v) => void toggle(m.employeeId, m.name, v === true)} />
                    <span className="break-words font-medium">{m.name}</span>
                  </label>
                  {!info.canEdit && <p className="text-xs text-muted-foreground">主な所属店舗の店長か給与担当が指定します</p>}
                </div>
                <div className="flex flex-wrap gap-1" role="group" aria-label={`${m.name}の指定済みの法定休日`}>
                  {mine.length === 0 ? <span className="text-xs text-muted-foreground">この期間の指定なし</span>
                    : mine.map((d) => <StateBadge key={d} kind={d === date ? "warn" : "info"}>法定休日 {dayLabel(d)}</StateBadge>)}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <StatusLine phase={act.phase} message={act.message} />
    </section>
  );
}

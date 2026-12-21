"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Section, StatusLine, api, dayLabel, hhmm, jstDay, selectCls, useAction } from "./kit";

type ShiftTime = { id: string; date: string; startAt: string; endAt: string };
type EmployeeCover = ShiftTime & { storeName: string; own: boolean; volunteered: boolean; actionable: boolean; status: string };
type EmployeeData = { shifts: (ShiftTime & { storeName: string })[]; requests: EmployeeCover[] };
type ManagerCover = ShiftTime & { requester: string; volunteer: string | null; status: string };
const STATUS: Record<string, string> = { open: "募集中", pending: "店長の承認待ち", approved: "承認済み", rejected: "却下", canceled: "取り消し済み" };
const shiftTime = (shift: ShiftTime) => `${dayLabel(shift.date)} ${hhmm(shift.startAt)}〜${jstDay(shift.endAt) > shift.date ? "翌" : ""}${hhmm(shift.endAt)}`;

function useCoverData<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const result = await api<T>(path);
    if (result.ok) setData(result.data);
    setError(result.ok ? "" : result.error);
  }, [path]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  return { data, error, load };
}

export function EmployeeCoverPanel() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button type="button" variant="outline" className="min-h-11" aria-expanded={open} aria-controls="employee-cover" onClick={() => setOpen(!open)}>代打を探す・引き受ける</Button>
      {open && <div id="employee-cover" className="mt-3"><EmployeeCoverRequests /></div>}
    </div>
  );
}

function EmployeeCoverRequests() {
  const { data, error, load } = useCoverData<EmployeeData>("employee/shift-cover");
  const [assignmentId, setAssignmentId] = useState("");
  const act = useAction();
  async function write(path: string, body: unknown, message: string) {
    const result = await act.run(() => api(path, { method: "POST", body }), message);
    if (result.ok) setAssignmentId("");
    if (result.ok || result.status === 409) await load();
  }
  return (
    <Section title="代打">
      {error && <p role="alert" className="mb-2 text-sm text-error-text">{error} <button type="button" className="underline" onClick={() => void load()}>再読み込み</button></p>}
      {!data && !error && <p role="status" className="text-sm">読み込み中…</p>}
      {data && (
        <div className="flex flex-col gap-3">
          {data.shifts.length > 0 && (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {
              e.preventDefault();
              if (assignmentId) void write("employee/shift-cover", { assignmentId }, "代打の募集を始めました");
            }}>
              <div className="min-w-0 grow">
                <label htmlFor="cover-shift" className="text-sm font-medium">代打を探す勤務</label>
                <select id="cover-shift" className={selectCls} value={assignmentId} onChange={(e) => setAssignmentId(e.target.value)}>
                  <option value="">公開済みの勤務を選択</option>
                  {data.shifts.map((s) => <option key={s.id} value={s.id}>{shiftTime(s)}　{s.storeName}</option>)}
                </select>
              </div>
              <Button disabled={!assignmentId || act.phase === "saving"} className="min-h-11">募集する</Button>
            </form>
          )}
          <StatusLine phase={act.phase} message={act.message} />
          {data.requests.length === 0 && <p className="text-sm text-muted-foreground">代打の募集はありません。</p>}
          <ul className="divide-y divide-talmo-divider">
            {data.requests.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
                <div><p className="font-semibold">{shiftTime(r)}　{r.storeName}</p>
                  <p className="text-muted-foreground">{r.own ? "自分の募集 ・ " : r.volunteered ? "引き受けた勤務 ・ " : ""}{STATUS[r.status] ?? r.status}</p></div>
                {r.actionable && (r.status === "open" || r.status === "pending") && (
                  <Button type="button" variant="outline" disabled={act.phase === "saving"} className="min-h-11" onClick={() => {
                    const action = r.own ? "cancel" : r.volunteered ? "withdraw" : "volunteer";
                    const message = action === "volunteer" ? "引き受けました。店長の承認をお待ちください" : "取り消しました";
                    void write("employee/shift-cover/action", { id: r.id, action }, message);
                  }}>{r.own ? "募集を取り消す" : r.volunteered ? "辞退する" : "引き受ける"}</Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

export function ManagerCoverPanel({ storeId, onChanged }: { storeId: string; onChanged: () => Promise<void> }) {
  const { data, error, load } = useCoverData<ManagerCover[]>(`manager/shift-cover?storeId=${encodeURIComponent(storeId)}`);
  const act = useAction();
  async function decide(id: string, approved: boolean) {
    const result = await act.run(() => api("manager/shift-cover", { method: "POST", body: { id, approved } }),
      approved ? "代打を承認し、勤務を更新しました" : "代打の引き受けを却下しました");
    if (result.ok) await Promise.all([load(), onChanged()]);
    else if (result.status === 409) await load();
  }
  return (
    <Section title="代打の承認">
      {error && <p role="alert" className="mb-2 text-sm text-error-text">{error} <button type="button" className="underline" onClick={() => void load()}>再読み込み</button></p>}
      {!data && !error && <p role="status" className="text-sm">読み込み中…</p>}
      {data?.length === 0 && <p className="text-sm text-muted-foreground">代打申請はありません。</p>}
      <StatusLine phase={act.phase} message={act.message} />
      <ul className="divide-y divide-talmo-divider">
        {data?.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
            <div>
              <p className="font-semibold">{shiftTime(r)}</p>
              <p>{r.volunteer ? `${r.requester} → ${r.volunteer}` : r.requester}</p>
              <p className="text-muted-foreground">{STATUS[r.status] ?? r.status}</p>
            </div>
            {r.status === "pending" && (
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => void decide(r.id, false)}>却下</Button>
                <Button type="button" disabled={act.phase === "saving"} onClick={() => void decide(r.id, true)}>承認して勤務を変更</Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}

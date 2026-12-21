"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { jstDateOf } from "@/lib/talmo/time";
import { useApi } from "./employee/employee-home";
import { api, Field, Section, selectCls, StatusLine, useAction, yen } from "./kit";

type Mode = "daily" | "monthly" | "none";
type Store = { id: string; name: string };
type Request = {
  id: string; storeId: string; store: { name: string }; mode: Mode;
  effectiveFrom: string; fromStation: string | null; toStation: string | null; amount: number;
  status: "pending" | "approved" | "rejected" | "canceled" | "superseded";
};
type ManagerRequest = Request & { employee: { name: string } };

const statusLabel: Record<Request["status"], string> = {
  pending: "承認待ち", approved: "承認済み", rejected: "却下", canceled: "取り消し済み", superseded: "変更済み",
};

function RequestDetails({ request }: { request: Request }) {
  return (
    <div className="min-w-0 space-y-1 text-sm">
      <p className="break-words font-semibold">{request.store.name}</p>
      {request.mode !== "none" && <p className="break-words">{request.fromStation} → {request.toStation}</p>}
      <p>{request.mode === "none" ? "支給の停止" : request.mode === "monthly" ? `定期代 ${yen(request.amount)}／月` : `往復 ${yen(request.amount)}／出勤日`}</p>
      <p className="text-muted-foreground">{request.effectiveFrom}から適用</p>
    </div>
  );
}

function LoadError({ reload, message }: { reload: () => void; message: string }) {
  return <p role="alert" className="text-sm text-error-text">{message} <button type="button" className="underline" onClick={reload}>再読み込み</button></p>;
}

export function MyCommutePanel() {
  const { s, reload } = useApi<{ stores: Store[]; requests: Request[] }>("employee/commute");
  const [mode, setMode] = useState<Mode>("daily");
  const [storeId, setStoreId] = useState("");
  const [fromStation, setFromStation] = useState("");
  const [toStation, setToStation] = useState("");
  const [amount, setAmount] = useState("");
  const [effectiveFrom, setEffectiveFrom] = useState(() => jstDateOf(new Date()));
  const act = useAction();
  const saving = act.phase === "saving";
  const requests = s.status === "ok" ? s.data.requests : [];
  const assigned = s.status === "ok" ? s.data.stores : [];
  const approved = new Map(requests.filter((r) => r.status === "approved").map((r) => [r.storeId, { id: r.storeId, name: r.store.name }]));
  const stores = mode === "none" ? [...approved.values()] : assigned;
  const selectedStore = stores.some((store) => store.id === storeId) ? storeId : "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    const start = mode === "monthly" ? `${effectiveFrom.slice(0, 7)}-01` : effectiveFrom;
    const common = { storeId: selectedStore, effectiveFrom: start, mode };
    const body = mode === "none" ? common : { ...common, fromStation, toStation, amount: Number(amount) };
    const result = await act.run(() => api("employee/commute", { method: "POST", body }), "通勤手当を申請しました。承認をお待ちください");
    if (result.ok) reload();
  }

  async function cancel(id: string) {
    const result = await act.run(() => api("employee/commute/cancel", { method: "POST", body: { id } }), "申請を取り消しました");
    if (result.ok || result.status === 409) reload();
  }

  return (
    <>
      <Section title="通勤手当の申請">
        <p className="mb-4 text-sm text-muted-foreground">日額は店舗ごとの締め済み出勤日数で集計します。定期代の開始・終了は月の初日を指定してください。</p>
        <StatusLine phase={act.phase} message={act.message} />
        {s.status === "loading" && <p role="status" className="text-sm">読み込み中…</p>}
        {s.status === "error" && <LoadError reload={reload} message={s.error} />}
        {s.status === "ok" && (assigned.length > 0 || approved.size > 0) && (
          <form onSubmit={submit}>
            <fieldset disabled={saving} className="grid min-w-0 gap-3 sm:grid-cols-2">
              <Field label="支給方式" htmlFor="commute-mode">
                <select id="commute-mode" className={selectCls} value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
                  <option value="daily">出勤日ごとの往復運賃</option>
                  <option value="monthly">定期代（月額）</option>
                  {approved.size > 0 && <option value="none">支給を停止</option>}
                </select>
              </Field>
              <Field label="勤務先" htmlFor="commute-store">
                <select id="commute-store" className={selectCls} required value={selectedStore} onChange={(e) => setStoreId(e.target.value)}>
                  <option value="">店舗を選択</option>
                  {stores.map((store) => <option key={store.id} value={store.id}>{store.name}</option>)}
                </select>
              </Field>
              {mode !== "none" && (
                <>
                  <Field label="出発駅（路線名も記入可）" htmlFor="commute-from">
                    <Input id="commute-from" required maxLength={60} value={fromStation} onChange={(e) => setFromStation(e.target.value)} />
                  </Field>
                  <Field label="到着駅（路線名も記入可）" htmlFor="commute-to">
                    <Input id="commute-to" required maxLength={60} value={toStation} onChange={(e) => setToStation(e.target.value)} />
                  </Field>
                  <Field label={mode === "daily" ? "往復運賃（円）" : "定期代（月額・円）"} htmlFor="commute-amount">
                    <Input id="commute-amount" type="number" inputMode="numeric" required min={1} max={10000000} value={amount} onChange={(e) => setAmount(e.target.value)} />
                  </Field>
                </>
              )}
              <Field label={mode === "monthly" ? "適用開始月" : "適用開始日"} htmlFor="commute-start">
                <Input id="commute-start" type={mode === "monthly" ? "month" : "date"} required
                  value={mode === "monthly" ? effectiveFrom.slice(0, 7) : effectiveFrom}
                  onChange={(e) => setEffectiveFrom(mode === "monthly" && e.target.value ? `${e.target.value}-01` : e.target.value)} />
              </Field>
              <Button className="min-h-11 justify-self-start" disabled={!selectedStore || saving}>申請する</Button>
            </fieldset>
          </form>
        )}
        {s.status === "ok" && assigned.length === 0 && approved.size === 0 && <p className="text-sm">申請できる店舗がありません。</p>}
      </Section>
      {s.status === "ok" && (
        <Section title="申請履歴">
          {requests.length === 0 && <p className="text-sm text-muted-foreground">通勤手当の申請はありません。</p>}
          <ul className="divide-y divide-talmo-divider">
            {requests.map((request) => (
              <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <RequestDetails request={request} />
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span>{statusLabel[request.status]}</span>
                  {request.status === "pending" && (
                    <Button type="button" variant="outline" disabled={saving} className="min-h-11" onClick={() => void cancel(request.id)}>取り消す</Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

export function CommuteApprovals({ storeId }: { storeId?: string }) {
  const path = storeId ? `manager/commute?storeId=${encodeURIComponent(storeId)}` : "manager/commute";
  const { s, reload } = useApi<ManagerRequest[]>(path);
  const act = useAction();
  async function decide(id: string, approved: boolean) {
    const result = await act.run(() => api("manager/commute", { method: "POST", body: { id, approved } }),
      approved ? "通勤手当を承認しました" : "通勤手当の申請を却下しました");
    if (result.ok || result.status === 409) reload();
  }

  return (
    <Section title="通勤手当の承認">
      <StatusLine phase={act.phase} message={act.message} />
      {s.status === "loading" && <p role="status" className="text-sm">読み込み中…</p>}
      {s.status === "error" && <LoadError reload={reload} message={s.error} />}
      {s.status === "ok" && (
        <>
          {s.data.length === 0 && <p className="text-sm text-muted-foreground">承認待ちの申請はありません。</p>}
          <ul className="divide-y divide-talmo-divider">
            {s.data.map((request) => (
              <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="mb-1 break-words text-sm font-semibold">{request.employee.name}</p>
                  <RequestDetails request={request} />
                </div>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" className="min-h-11" disabled={act.phase === "saving"} onClick={() => void decide(request.id, false)}>却下</Button>
                  <Button type="button" className="min-h-11" disabled={act.phase === "saving"} onClick={() => void decide(request.id, true)}>承認する</Button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Section>
  );
}

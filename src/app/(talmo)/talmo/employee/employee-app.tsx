"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PrivateProfilePanel } from "./private-profile-panel";
import { Field, Section, StateBadge, StatusLine, TabShell, api, dayLabel, eachDay, hhmm, selectCls, textareaCls, todayJst, useAction, yen } from "../kit";

type PunchStateRes = {
  state: "off" | "working" | "break";
  allowed: string[];
  currentStoreId: string | null;
  stores: { id: string; name: string; kind: string }[];
  events: { id: string; type: string; workDate: string; occurredAt: string }[];
};
type Period = {
  id: string; storeId: string; storeName: string; startDate: string; endDate: string; status: string; publishedVersion: number; submitDeadline: string | null;
  preferences: { date: string; kind: string; startTime: string | null; endTime: string | null }[];
};
type MyShift = { id: string; date: string; startAt: string; endAt: string; storeName: string; version: number };
type Correction = { id: string; workDate: string; reason: string; status: string; decisionNote: string | null };
type Payslip = { id: string; targetMonth: string; version: number; payDate: string; totalPayment: number; totalDeduction: number; netPayment: number };

const PUNCH_LABEL: Record<string, string> = { clock_in: "出勤", break_start: "休憩開始", break_end: "休憩終了", clock_out: "退勤" };
const STATE_LABEL = { off: "勤務外", working: "勤務中", break: "休憩中" } as const;
const newKey = () => crypto.randomUUID().replace(/-/g, "");

const TAB_KEYS = ["punch", "prefs", "shifts", "fix", "slips", "private"];

/** defaultTab: お知らせのリンク(?tab=...)から開く画面。未知の値は無視する */
export function EmployeeApp({ defaultTab }: { defaultTab?: string }) {
  return (
    <TabShell
      defaultValue={defaultTab && TAB_KEYS.includes(defaultTab) ? defaultTab : undefined}
      tabs={[
        { value: "punch", label: "打刻", content: <PunchPanel /> },
        { value: "prefs", label: "希望提出", content: <PreferencePanel /> },
        { value: "shifts", label: "シフト", content: <ShiftPanel /> },
        { value: "fix", label: "修正申請", content: <CorrectionPanel /> },
        { value: "slips", label: "給与明細", content: <PayslipPanel /> },
        { value: "private", label: "個人情報・振込口座", content: <PrivateProfilePanel /> },
      ]}
    />
  );
}

function PunchPanel() {
  const [st, setSt] = useState<PunchStateRes | null>(null);
  const [storeId, setStoreId] = useState("");
  const act = useAction();
  // 同じ操作の再送には同じキーを使い、サーバー側で二重登録を防ぐ。成功・確定的な失敗でキーを更新する
  const keys = useRef<Record<string, string>>({});

  const load = useCallback(async () => {
    const r = await api<PunchStateRes>("employee/punch");
    if (r.ok) {
      setSt(r.data);
      setStoreId((cur) => cur || r.data.stores[0]?.id || "");
    } else {
      act.setPhase("error");
      act.setMessage(`失敗: ${r.error}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function punch(type: string) {
    const requestKey = (keys.current[type] ??= newKey());
    const r = await act.run(() => api<{ duplicate: boolean }>("employee/punch", { method: "POST", body: { type, requestKey, storeId: type === "clock_in" ? storeId : undefined } }), `${PUNCH_LABEL[type]}を記録しました`);
    if (r.ok || r.status !== 0) delete keys.current[type]; // 通信失敗(status 0)のときだけ同じキーで再送
    await load();
  }

  return (
    <Section title="打刻">
      {!st ? (
        <p className="text-sm text-muted-foreground">読み込み中…</p>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="flex items-center gap-2 text-lg font-semibold" data-testid="punch-state">
            現在の状態: <StateBadge kind={st.state === "off" ? "info" : st.state === "working" ? "ok" : "warn"}>{STATE_LABEL[st.state]}</StateBadge>
          </p>
          {st.state === "off" && st.stores.length > 1 && (
            <Field label="勤務する店舗(応援勤務はここで選択)" htmlFor="punch-store">
              <select id="punch-store" className={selectCls} value={storeId} onChange={(e) => setStoreId(e.target.value)}>
                {st.stores.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}{s.kind === "support" ? "(応援)" : ""}</option>
                ))}
              </select>
            </Field>
          )}
          <div className="grid grid-cols-2 gap-2">
            {(["clock_in", "break_start", "break_end", "clock_out"] as const).map((t) => (
              <Button
                key={t}
                size="lg"
                className="h-14 text-base"
                variant={t === "clock_out" ? "destructive" : "default"}
                disabled={!st.allowed.includes(t) || act.phase === "saving"}
                onClick={() => punch(t)}
              >
                {PUNCH_LABEL[t]}
              </Button>
            ))}
          </div>
          <StatusLine phase={act.phase} message={act.message} />
          <div>
            <h3 className="mb-1 text-sm font-semibold">直近の打刻</h3>
            {st.events.length === 0 ? (
              <p className="text-sm text-muted-foreground">打刻はまだありません</p>
            ) : (
              <ul className="divide-y divide-border rounded-md border border-border text-sm">
                {st.events.map((e) => (
                  <li key={e.id} className="flex justify-between px-3 py-2">
                    <span>{dayLabel(e.workDate)} {PUNCH_LABEL[e.type]}</span>
                    <span className="tabular-nums">{hhmm(e.occurredAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Section>
  );
}

type Draft = Record<string, { kind: "" | "work" | "off"; startTime: string; endTime: string }>;

function PreferencePanel() {
  const [periods, setPeriods] = useState<Period[] | null>(null);
  const [periodId, setPeriodId] = useState("");
  const [draft, setDraft] = useState<Draft>({});
  const act = useAction();

  const load = useCallback(async () => {
    const r = await api<Period[]>("employee/periods");
    if (r.ok) {
      setPeriods(r.data);
      setPeriodId((cur) => cur || r.data.find((p) => p.status === "draft")?.id || r.data[0]?.id || "");
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const period = periods?.find((p) => p.id === periodId);
  useEffect(() => {
    if (!period) return;
    const d: Draft = {};
    for (const p of period.preferences) d[p.date] = { kind: p.kind as "work" | "off", startTime: p.startTime ?? "10:00", endTime: p.endTime ?? "18:00" };
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraft(d);
  }, [period]);

  function update(date: string, patch: Partial<Draft[string]>) {
    setDraft((cur) => {
      const base: Draft[string] = cur[date] ?? { kind: "", startTime: "10:00", endTime: "18:00" };
      return { ...cur, [date]: { ...base, ...patch } };
    });
    act.markUnsaved();
  }

  async function submit() {
    if (!period) return;
    const items = Object.entries(draft)
      .filter(([, v]) => v.kind)
      .map(([date, v]) => (v.kind === "work" ? { date, kind: v.kind, startTime: v.startTime, endTime: v.endTime } : { date, kind: v.kind }));
    if (items.length === 0) {
      act.setPhase("error");
      act.setMessage("失敗: 提出する日がありません。勤務希望か休み希望を選んでください");
      return;
    }
    const r = await act.run(() => api("employee/preferences", { method: "POST", body: { periodId: period.id, items } }), `${items.length}日分を提出しました(保存済み)`);
    if (r.ok) await load();
  }

  if (!periods) return <Section title="希望シフトの提出"><p className="text-sm">読み込み中…</p></Section>;
  if (periods.length === 0) return <Section title="希望シフトの提出"><p className="text-sm text-muted-foreground">提出できるシフト期間がありません。店長が期間を作成するまでお待ちください。</p></Section>;
  const locked = period?.status === "published";
  return (
    <Section title="希望シフトの提出">
      <Field label="対象期間" htmlFor="pref-period">
        <select id="pref-period" className={selectCls} value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
          {periods.map((p) => (
            <option key={p.id} value={p.id}>{p.storeName} {p.startDate}〜{p.endDate}({p.status === "published" ? "公開済み" : "受付中"})</option>
          ))}
        </select>
      </Field>
      {period?.submitDeadline && !locked && <p className="mt-2 text-sm">提出締切: <span className="font-semibold">{new Date(period.submitDeadline).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}</span></p>}
      {locked && <Alert variant="warn" className="mt-2"><AlertDescription>公開済みのため、希望の変更はできません。変更は店長へ連絡してください。</AlertDescription></Alert>}
      {period && (
        <ul className="mt-3 flex flex-col gap-2">
          {eachDay(period.startDate, period.endDate).map((date) => {
            const v = draft[date] ?? { kind: "", startTime: "10:00", endTime: "18:00" };
            return (
              <li key={date} className="rounded-md border border-border p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-20 shrink-0 text-sm font-semibold">{dayLabel(date)}</span>
                  <select aria-label={`${dayLabel(date)}の希望`} className={`${selectCls} w-32`} disabled={locked} value={v.kind} onChange={(e) => update(date, { kind: e.target.value as Draft[string]["kind"] })}>
                    <option value="">未入力</option>
                    <option value="work">勤務希望</option>
                    <option value="off">休み希望</option>
                  </select>
                  {v.kind === "work" && (
                    <>
                      <Input aria-label={`${dayLabel(date)}の開始時刻`} type="time" className="w-28" disabled={locked} value={v.startTime} onChange={(e) => update(date, { startTime: e.target.value })} />
                      <span aria-hidden="true">〜</span>
                      <Input aria-label={`${dayLabel(date)}の終了時刻`} type="time" className="w-28" disabled={locked} value={v.endTime} onChange={(e) => update(date, { endTime: e.target.value })} />
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="sticky bottom-0 mt-3 bg-card pb-1 pt-2">
        <Button className="h-12 w-full" disabled={locked || act.phase === "saving"} onClick={submit}>提出する</Button>
        <StatusLine phase={act.phase} message={act.message} />
      </div>
    </Section>
  );
}

function ShiftPanel() {
  const [shifts, setShifts] = useState<MyShift[] | null>(null);
  useEffect(() => {
    const t = todayJst();
    void api<MyShift[]>(`employee/shifts?from=${t}&to=9999-12-31`).then((r) => r.ok && setShifts(r.data));
  }, []);
  return (
    <Section title="確定シフト(公開済み)">
      {!shifts ? <p className="text-sm">読み込み中…</p> : shifts.length === 0 ? (
        <p className="text-sm text-muted-foreground">公開されたシフトはまだありません</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {shifts.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-1 px-3 py-2 text-sm">
              <span className="font-semibold">{dayLabel(s.date)}</span>
              <span className="tabular-nums">{hhmm(s.startAt)} 〜 {hhmm(s.endAt)}</span>
              <span className="text-muted-foreground">{s.storeName}(第{s.version}版)</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function CorrectionPanel() {
  const [stores, setStores] = useState<PunchStateRes["stores"]>([]);
  const [list, setList] = useState<Correction[]>([]);
  const [f, setF] = useState({ storeId: "", workDate: todayJst(), clockIn: "", clockOut: "", breakMinutes: "", reason: "" });
  const act = useAction();
  const load = useCallback(async () => {
    const [s, c] = await Promise.all([api<PunchStateRes>("employee/punch"), api<Correction[]>("employee/corrections")]);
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
    setF((cur) => ({ ...cur, ...patch }));
    act.markUnsaved();
  };
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const r = await act.run(
      () => api("employee/corrections", { method: "POST", body: { storeId: f.storeId, workDate: f.workDate, reason: f.reason, clockIn: f.clockIn || null, clockOut: f.clockOut || null, breakMinutes: f.breakMinutes === "" ? null : Number(f.breakMinutes) } }),
      "申請しました(確認待ち)"
    );
    if (r.ok) {
      setF((cur) => ({ ...cur, reason: "", clockIn: "", clockOut: "", breakMinutes: "" }));
      await load();
    }
  }
  return (
    <>
      <Section title="打刻の修正申請">
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          <Field label="店舗" htmlFor="fix-store">
            <select id="fix-store" className={selectCls} value={f.storeId} onChange={(e) => set({ storeId: e.target.value })}>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
          <Field label="対象日(出勤した日)" htmlFor="fix-date"><Input id="fix-date" type="date" value={f.workDate} onChange={(e) => set({ workDate: e.target.value })} required /></Field>
          <Field label="正しい出勤日時" htmlFor="fix-in"><Input id="fix-in" type="datetime-local" value={f.clockIn} onChange={(e) => set({ clockIn: e.target.value })} /></Field>
          <Field label="正しい退勤日時(日またぎは翌日の日付)" htmlFor="fix-out"><Input id="fix-out" type="datetime-local" value={f.clockOut} onChange={(e) => set({ clockOut: e.target.value })} /></Field>
          <Field label="休憩(分)" htmlFor="fix-break"><Input id="fix-break" type="number" min={0} max={480} inputMode="numeric" value={f.breakMinutes} onChange={(e) => set({ breakMinutes: e.target.value })} /></Field>
          <Field label="理由(必須)" htmlFor="fix-reason" className="sm:col-span-2">
            <textarea id="fix-reason" className={textareaCls} maxLength={200} required value={f.reason} onChange={(e) => set({ reason: e.target.value })} />
          </Field>
          <div className="sm:col-span-2">
            <Button type="submit" className="h-12 w-full sm:w-auto" disabled={act.phase === "saving"}>申請する</Button>
            <StatusLine phase={act.phase} message={act.message} />
          </div>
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
                <p className="mt-1 break-words text-muted-foreground">理由: {c.reason}</p>
                {c.decisionNote && <p className="mt-1 break-words">店長コメント: {c.decisionNote}</p>}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function PayslipPanel() {
  const [slips, setSlips] = useState<Payslip[] | null>(null);
  useEffect(() => {
    void api<Payslip[]>("employee/payslips").then((r) => r.ok && setSlips(r.data));
  }, []);
  return (
    <Section title="給与明細(確定済みのみ)">
      {!slips ? <p className="text-sm">読み込み中…</p> : slips.length === 0 ? (
        <p className="text-sm text-muted-foreground">確定済みの明細はまだありません</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {slips.map((s) => (
            <li key={s.id} className="rounded-md border border-border p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">{s.targetMonth}{s.version > 1 ? `(訂正第${s.version}版)` : ""}</span>
                <StateBadge kind="done">確定</StateBadge>
              </div>
              <dl className="mt-2 grid grid-cols-3 gap-1 text-xs">
                <div><dt className="text-muted-foreground">総支給</dt><dd className="tabular-nums">{yen(s.totalPayment)}</dd></div>
                <div><dt className="text-muted-foreground">控除</dt><dd className="tabular-nums">{yen(s.totalDeduction)}</dd></div>
                <div><dt className="text-muted-foreground">差引支給</dt><dd className="font-bold tabular-nums">{yen(s.netPayment)}</dd></div>
              </dl>
              <Button asChild variant="outline" size="sm" className="mt-2">
                <a href={`/api/talmo/employee/payslip-pdf?id=${encodeURIComponent(s.id)}`}>PDFを開く</a>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

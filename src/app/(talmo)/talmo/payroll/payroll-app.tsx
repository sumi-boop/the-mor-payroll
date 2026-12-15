"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, Section, StateBadge, StatusLine, TabShell, api, minutesLabel, selectCls, useAction, yen } from "../kit";
import { FLAG_LABELS } from "./flags";

type Setup = {
  employeeId: string; name: string; employeeNumber: string | null; required: string[];
  payTerms: { effectiveFrom: string; payType: string; hourlyWage: number | null; monthlyAmount: number | null; commuteAllowance: number }[];
  deductions: { kind: string; label: string; status: string; amount: number }[];
};
type Line = {
  id: string; employeeId: string; employeeName: string; employeeNumber: string | null; payType: string;
  workDays: number; workMinutes: number; overtimeMinutes: number; nightMinutes: number;
  baseSalary: number; overtimeAllowance: number; nightAllowance: number; commuteAllowance: number; totalPayment: number;
  totalDeduction: number; netPayment: number; paidBefore: number; payableDelta: number; flags: { code: string; kinds?: string[] }[];
};
type Summary = { count: number; totalPayment: number; totalDeduction: number; netPayment: number; transferCount: number; transferAmount: number };
type Run = { id: string; targetMonth: string; version: number; status: string; payDate: string; lines: Line[]; summary: Summary; blockingCount: number };
type RunItem = { id: string; version: number; status: string; payDate: string; summary: Summary };
type Transfer = { rows: { key: string; employeeName: string; amount: number; kind: string }[]; count: number; totalAmount: number; overpaid: { employeeName: string; amount: number }[] };

const STATUS_LABEL: Record<string, string> = { unset: "未設定", amount: "金額あり", confirmed_zero: "確認済み0円", not_applicable: "適用なし", not_required: "対象外(加入なし)" };
const KIND_JA: Record<string, string> = { health: "健康保険料", care: "介護保険料", pension: "厚生年金保険料", employment: "雇用保険料", incomeTax: "所得税", residentTax: "住民税", other: "その他控除" };

function currentMonth() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" }).slice(0, 7);
}

export function PayrollApp() {
  const [month, setMonth] = useState(currentMonth());
  return (
    <div className="flex flex-col gap-3">
      <Section title="対象期間(給与月)">
        <Field label="対象年月" htmlFor="pay-month"><Input id="pay-month" type="month" className="max-w-48" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></Field>
      </Section>
      <TabShell
        tabs={[
          { value: "setup", label: "条件・控除", content: <SetupPanel key={`s${month}`} month={month} /> },
          { value: "calc", label: "給与計算", content: <CalcPanel key={`c${month}`} month={month} /> },
          { value: "out", label: "出力", content: <OutputPanel key={`o${month}`} month={month} /> },
        ]}
      />
    </div>
  );
}

function SetupPanel({ month }: { month: string }) {
  const [list, setList] = useState<Setup[] | null>(null);
  const load = useCallback(async () => {
    const r = await api<Setup[]>(`payroll/setup?month=${month}`);
    if (r.ok) setList(r.data);
  }, [month]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  if (!list) return <p className="text-sm">読み込み中…</p>;
  const unset = list.reduce((s, e) => s + e.deductions.filter((d) => d.status === "unset").length, 0);
  return (
    <>
      <Section title="従業員ごとの給与条件と控除の承認">
        <p className="text-sm">未設定の控除: <b className={unset > 0 ? "text-error-text" : ""} data-testid="unset-count">{unset}</b>件(0件になるまで給与期間は確定できません)</p>
      </Section>
      {list.map((e) => <EmployeeSetup key={e.employeeId} e={e} month={month} onSaved={load} />)}
    </>
  );
}

function EmployeeSetup({ e, month, onSaved }: { e: Setup; month: string; onSaved: () => Promise<void> }) {
  const [term, setTerm] = useState({ effectiveFrom: `${month}-01`, payType: "hourly", hourlyWage: "", monthlyAmount: "", commuteAllowance: "0" });
  const [ded, setDed] = useState<Record<string, { state: string; amount: string }>>({});
  const tAct = useAction();
  const dAct = useAction();
  async function saveTerm(ev: React.FormEvent) {
    ev.preventDefault();
    const body = { employeeId: e.employeeId, effectiveFrom: term.effectiveFrom, payType: term.payType, hourlyWage: term.payType === "hourly" ? Number(term.hourlyWage) : null, monthlyAmount: term.payType === "monthly" ? Number(term.monthlyAmount) : null, commuteAllowance: Number(term.commuteAllowance || 0) };
    const r = await tAct.run(() => api("payroll/pay-term", { method: "POST", body }), "給与条件を保存しました");
    if (r.ok) await onSaved();
  }
  async function saveDed(kind: string) {
    const d = ded[kind];
    if (!d?.state) return;
    const r = await dAct.run(() => api("payroll/deduction", { method: "POST", body: { employeeId: e.employeeId, targetMonth: month, kind, state: d.state, amount: d.state === "amount" ? Number(d.amount) : undefined } }), `${KIND_JA[kind]}を承認しました`);
    if (r.ok) await onSaved();
  }
  const needs = e.deductions.filter((d) => d.status === "unset").length;
  return (
    <Section title={`${e.name}${e.employeeNumber ? `(${e.employeeNumber})` : ""}`}>
      <div className="mb-2 flex flex-wrap gap-1">{needs > 0 ? <StateBadge kind="error">要確認: 控除{needs}件が未設定</StateBadge> : <StateBadge kind="ok">控除は承認済み</StateBadge>}</div>
      <h3 className="text-sm font-semibold">適用中の給与条件</h3>
      {e.payTerms.length === 0 ? <p className="text-sm text-error-text">未設定です</p> : (
        <ul className="mb-2 text-sm">{e.payTerms.map((t) => <li key={t.effectiveFrom}>{t.effectiveFrom}〜 {t.payType === "hourly" ? `時給${yen(t.hourlyWage ?? 0)}` : `月給${yen(t.monthlyAmount ?? 0)}`} / 通勤手当{yen(t.commuteAllowance)}</li>)}</ul>
      )}
      <form onSubmit={saveTerm} className="grid gap-2 sm:grid-cols-5">
        <Field label="適用日" htmlFor={`t-from-${e.employeeId}`}><Input id={`t-from-${e.employeeId}`} type="date" value={term.effectiveFrom} onChange={(ev) => { setTerm({ ...term, effectiveFrom: ev.target.value }); tAct.markUnsaved(); }} required /></Field>
        <Field label="区分" htmlFor={`t-type-${e.employeeId}`}>
          <select id={`t-type-${e.employeeId}`} className={selectCls} value={term.payType} onChange={(ev) => { setTerm({ ...term, payType: ev.target.value }); tAct.markUnsaved(); }}><option value="hourly">時給</option><option value="monthly">月給</option></select>
        </Field>
        {term.payType === "hourly"
          ? <Field label="時給(円)" htmlFor={`t-w-${e.employeeId}`}><Input id={`t-w-${e.employeeId}`} type="number" min={1} inputMode="numeric" value={term.hourlyWage} onChange={(ev) => { setTerm({ ...term, hourlyWage: ev.target.value }); tAct.markUnsaved(); }} required /></Field>
          : <Field label="月給(円)" htmlFor={`t-m-${e.employeeId}`}><Input id={`t-m-${e.employeeId}`} type="number" min={1} inputMode="numeric" value={term.monthlyAmount} onChange={(ev) => { setTerm({ ...term, monthlyAmount: ev.target.value }); tAct.markUnsaved(); }} required /></Field>}
        <Field label="通勤手当(円)" htmlFor={`t-c-${e.employeeId}`}><Input id={`t-c-${e.employeeId}`} type="number" min={0} inputMode="numeric" value={term.commuteAllowance} onChange={(ev) => { setTerm({ ...term, commuteAllowance: ev.target.value }); tAct.markUnsaved(); }} /></Field>
        <div className="flex items-end"><Button type="submit" variant="outline" className="w-full" disabled={tAct.phase === "saving"}>条件を保存</Button></div>
      </form>
      <StatusLine phase={tAct.phase} message={tAct.message} />

      <h3 className="mt-4 text-sm font-semibold">{month} の控除(承認が必要)</h3>
      <ul className="mt-1 flex flex-col gap-2">
        {e.deductions.filter((d) => d.status !== "not_required" || d.kind === "other").map((d) => {
          const cur = ded[d.kind] ?? { state: "", amount: "" };
          return (
            <li key={d.kind} className="rounded-md border border-border p-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium">{d.label}</span>
                <StateBadge kind={d.status === "unset" ? "error" : d.status === "not_required" ? "info" : "ok"}>{STATUS_LABEL[d.status]}{d.status === "amount" && ` ${yen(d.amount)}`}</StateBadge>
              </div>
              <div className="mt-1 grid grid-cols-[1fr_auto] gap-2 sm:grid-cols-[10rem_8rem_auto]">
                <select aria-label={`${e.name} ${d.label}の承認`} className={selectCls} value={cur.state} onChange={(ev) => { setDed({ ...ded, [d.kind]: { ...cur, state: ev.target.value } }); dAct.markUnsaved(); }}>
                  <option value="">選択してください</option>
                  <option value="amount">金額を入力</option>
                  <option value="confirmed_zero">確認済み0円</option>
                  <option value="not_applicable">適用なし</option>
                </select>
                {cur.state === "amount" ? <Input aria-label={`${d.label}の金額`} type="number" min={1} inputMode="numeric" value={cur.amount} onChange={(ev) => setDed({ ...ded, [d.kind]: { ...cur, amount: ev.target.value } })} /> : <span className="hidden sm:block" />}
                <Button size="sm" className="h-10" variant="outline" disabled={!cur.state || dAct.phase === "saving"} onClick={() => saveDed(d.kind)}>承認して保存</Button>
              </div>
            </li>
          );
        })}
      </ul>
      <StatusLine phase={dAct.phase} message={dAct.message} />
    </Section>
  );
}

function SummaryBox({ s }: { s: Summary }) {
  return (
    <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-5" data-testid="run-summary">
      <div><dt className="text-muted-foreground">件数</dt><dd className="text-lg font-bold tabular-nums" data-testid="sum-count">{s.count}</dd></div>
      <div><dt className="text-muted-foreground">総支給額</dt><dd className="font-bold tabular-nums" data-testid="sum-total">{yen(s.totalPayment)}</dd></div>
      <div><dt className="text-muted-foreground">控除合計</dt><dd className="font-bold tabular-nums">{yen(s.totalDeduction)}</dd></div>
      <div><dt className="text-muted-foreground">差引支給額</dt><dd className="font-bold tabular-nums" data-testid="sum-net">{yen(s.netPayment)}</dd></div>
      <div><dt className="text-muted-foreground">今回の振込</dt><dd className="font-bold tabular-nums" data-testid="sum-transfer">{s.transferCount}件 / {yen(s.transferAmount)}</dd></div>
    </dl>
  );
}

function CalcPanel({ month }: { month: string }) {
  const [runs, setRuns] = useState<RunItem[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [payDate, setPayDate] = useState(`${month}-25`);
  const act = useAction();
  const loadRuns = useCallback(async () => {
    const r = await api<RunItem[]>(`payroll/runs?month=${month}`);
    if (r.ok) {
      setRuns(r.data);
      const last = r.data[r.data.length - 1];
      if (last) {
        const d = await api<Run>(`payroll/run?id=${last.id}`);
        if (d.ok) { setRun(d.data); setPayDate(d.data.payDate); }
      }
    }
  }, [month]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadRuns();
  }, [loadRuns]);

  async function compute() {
    const r = await act.run(() => api<Run>("payroll/compute", { method: "POST", body: { targetMonth: month, payDate } }), "計算しました(下書き・未確定)");
    if (r.ok) { setRun(r.data); await loadRuns(); }
  }
  async function finalize() {
    if (!run) return;
    const r = await act.run(() => api<Run>("payroll/finalize", { method: "POST", body: { runId: run.id } }), "確定しました");
    if (r.ok) { setRun(r.data); await loadRuns(); }
  }
  const finalized = run?.status === "finalized";
  const nextIsCorrection = runs.length > 0 && runs[runs.length - 1].status === "finalized";
  return (
    <>
      <Section title="給与計算(承認済み勤怠だけを使用)">
        <div className="grid items-end gap-2 sm:grid-cols-3">
          <Field label="支給日" htmlFor="calc-paydate"><Input id="calc-paydate" type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} /></Field>
          <Button className="h-10" onClick={compute} disabled={act.phase === "saving"}>{nextIsCorrection ? "訂正版として計算する" : "計算する(下書き)"}</Button>
          <Button className="h-10" variant="secondary" onClick={finalize} disabled={!run || finalized || run.blockingCount > 0 || act.phase === "saving"}>この内容で確定する</Button>
        </div>
        <StatusLine phase={act.phase} message={act.message} />
        {nextIsCorrection && <p className="mt-2 text-sm text-warn-text">確定済みの版があります。再計算すると訂正版になり、振込対象は差額のみです。</p>}
      </Section>
      {run && (
        <Section title={`${run.targetMonth} 第${run.version}版`}>
          <p className="mb-2 flex flex-wrap items-center gap-2 text-sm">
            状態: {finalized ? <StateBadge kind="done">確定</StateBadge> : <StateBadge kind="warn">下書き(未確定)</StateBadge>}
            {run.blockingCount > 0 ? <StateBadge kind="error" >要確認 {run.blockingCount}名</StateBadge> : <StateBadge kind="ok">要確認なし</StateBadge>}
          </p>
          <SummaryBox s={run.summary} />
          <ul className="mt-3 flex flex-col gap-2">
            {run.lines.map((l) => (
              <li key={l.id} className="rounded-md border border-border p-2 text-sm" data-testid="run-line">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-semibold">{l.employeeName}</span>
                  <span className="flex flex-wrap gap-1">
                    <StateBadge kind="info">{l.payType === "monthly" ? "月給" : "時給"}</StateBadge>
                    {l.flags.map((f) => <StateBadge key={f.code} kind={f.code === "no_attendance" ? "warn" : "error"}>要確認: {FLAG_LABELS[f.code] ?? f.code}{f.kinds ? `(${f.kinds.map((k) => KIND_JA[k]).join("・")})` : ""}</StateBadge>)}
                  </span>
                </div>
                <dl className="mt-1 grid grid-cols-2 gap-x-2 gap-y-1 text-xs sm:grid-cols-4">
                  <div><dt className="text-muted-foreground">勤務</dt><dd className="tabular-nums">{l.workDays}日 / {minutesLabel(l.workMinutes)}</dd></div>
                  <div><dt className="text-muted-foreground">時間外・深夜</dt><dd className="tabular-nums">{l.overtimeMinutes}分 / {l.nightMinutes}分</dd></div>
                  <div><dt className="text-muted-foreground">総支給</dt><dd className="tabular-nums">{yen(l.totalPayment)}</dd></div>
                  <div><dt className="text-muted-foreground">控除</dt><dd className="tabular-nums">{yen(l.totalDeduction)}</dd></div>
                  <div><dt className="text-muted-foreground">差引支給</dt><dd className="font-bold tabular-nums">{yen(l.netPayment)}</dd></div>
                  <div><dt className="text-muted-foreground">今回の振込</dt><dd className="tabular-nums">{yen(l.payableDelta)}</dd></div>
                </dl>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

function OutputPanel({ month }: { month: string }) {
  const [runs, setRuns] = useState<RunItem[]>([]);
  const [runId, setRunId] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [tl, setTl] = useState<Transfer | null>(null);
  useEffect(() => {
    void api<RunItem[]>(`payroll/runs?month=${month}`).then((r) => {
      if (!r.ok) return;
      const fin = r.data.filter((x) => x.status === "finalized");
      setRuns(fin);
      setRunId(fin[fin.length - 1]?.id ?? "");
    });
  }, [month]);
  useEffect(() => {
    if (!runId) return;
    void Promise.all([api<Run>(`payroll/run?id=${runId}`), api<Transfer>(`payroll/transfer-list?id=${runId}`)]).then(([a, b]) => {
      if (a.ok) setRun(a.data);
      if (b.ok) setTl(b.data);
    });
  }, [runId]);
  if (runs.length === 0) return <Section title="出力"><p className="text-sm text-muted-foreground">確定済みの給与期間がありません。給与計算で確定すると、明細PDF・ZIP・振込一覧を出力できます。</p></Section>;
  return (
    <>
      <Section title="確定版から出力">
        <Field label="確定版" htmlFor="out-run">
          <select id="out-run" className={selectCls} value={runId} onChange={(e) => setRunId(e.target.value)}>
            {runs.map((r) => <option key={r.id} value={r.id}>第{r.version}版{r.version > 1 ? "(訂正)" : ""} 支給日{r.payDate}</option>)}
          </select>
        </Field>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <Button asChild className="h-12"><a href={`/api/talmo/payroll/payslip-zip?id=${runId}`}>月次ZIP(明細PDF一括)をダウンロード</a></Button>
          <Button asChild variant="outline" className="h-12"><a href={`/api/talmo/payroll/transfer-csv?id=${runId}`}>振込一覧CSVをダウンロード</a></Button>
        </div>
        {run && <div className="mt-3"><SummaryBox s={run.summary} /></div>}
      </Section>
      {tl && (
        <Section title="振込一覧(ダミー口座)">
          <p className="mb-2 text-sm" data-testid="transfer-total">振込 {tl.count}件 / 合計 <b className="tabular-nums">{yen(tl.totalAmount)}</b></p>
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {tl.rows.map((r) => (
              <li key={r.key} className="flex flex-wrap items-center justify-between gap-1 px-3 py-2"><span>{r.employeeName} <span className="text-xs text-muted-foreground">({r.kind})</span></span><span className="tabular-nums">{yen(r.amount)}</span></li>
            ))}
          </ul>
          {tl.overpaid.length > 0 && <p className="mt-2 text-sm text-warn-text">過払い(次回精算が必要): {tl.overpaid.map((o) => `${o.employeeName} ${yen(o.amount)}`).join("、")}</p>}
        </Section>
      )}
      {run && (
        <Section title="個別の明細PDF">
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {run.lines.map((l) => (
              <li key={l.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="min-w-0 truncate">{l.employeeName}</span>
                <Button asChild size="sm" variant="outline"><a href={`/api/talmo/payroll/payslip-pdf?id=${l.id}`} aria-label={`${l.employeeName}の明細PDF`}>PDF</a></Button>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

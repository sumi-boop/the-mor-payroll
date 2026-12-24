"use client";

import { PayPreviewDetails } from "../pay-preview-details";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, Section, StateBadge, StatusLine, api, dayLabel, downloadWithStepUp, minutesLabel, selectCls, useAction, yen } from "../kit";
import { ManagementMenu } from "../management-menu";
import { CommuteApprovals } from "../commute-panel";
import { FLAG_LABELS } from "./flags";
import { centsToYenText, parseYenToCents } from "@/lib/talmo/yenCents";
import { StaffingEditor } from "../staffing-editor";
import { ShiftVisibilityPanel } from "../shift-visibility-panel";
import { PunchDisplayPanel } from "../punch-display-panel";
import { PrivateProfilesPanel } from "./private-profiles-panel";
import { NotificationAdminPanel } from "./notification-admin-panel";
import { AccountsPanel } from "../accounts-panel";
import { PayrollCsvImport } from "./payroll-csv-import";

type Setup = {
  employeeId: string; name: string; employeeNumber: string | null; required: string[];
  monthly: boolean; fixedOvertimeAmount: number; overtimeInput: number | null;
  payTerms: { effectiveFrom: string; payType: string; hourlyWage: number | null; monthlyAmount: number | null; commuteAllowance: number; fixedOvertimeAmount: number; holidayBasisCents: number | null; previewPaymentMethod: string | null }[];
  deductions: { kind: string; label: string; status: string; amount: number }[];
};
type Line = {
  id: string; employeeId: string; employeeName: string; employeeNumber: string | null; payType: string;
  workDays: number; workMinutes: number; overtimeMinutes: number; nightMinutes: number; overtimeOver60Minutes: number; holidayMinutes: number;
  baseSalary: number; overtimeAllowance: number; overtimeOver60Allowance: number; holidayAllowance: number; nightAllowance: number;
  fixedOvertimeAmount: number; overtimeTargetAmount: number; fixedOvertimeExcess: number; fixedOvertimePay: number;
  commuteAllowance: number; totalPayment: number;
  totalDeduction: number; netPayment: number; paidBefore: number; payableDelta: number; flags: { code: string; kinds?: string[] }[];
};
type Summary = { count: number; totalPayment: number; totalDeduction: number; netPayment: number; transferCount: number; transferAmount: number };
type Run = { id: string; targetMonth: string; version: number; status: string; payDate: string; lines: Line[]; summary: Summary; blockingCount: number };
type RunItem = { id: string; version: number; status: string; payDate: string; summary: Summary };
type Transfer = { rows: { key: string; employeeName: string; amount: number; kind: string }[]; count: number; totalAmount: number; overpaid: { employeeName: string; amount: number }[] };

const STATUS_LABEL: Record<string, string> = { unset: "未設定", amount: "金額あり", confirmed_zero: "確認済み0円", not_applicable: "適用なし", not_required: "対象外(加入なし)" };
const KIND_JA: Record<string, string> = { health: "健康保険料", care: "介護保険料", pension: "厚生年金保険料", employment: "雇用保険料", incomeTax: "所得税", residentTax: "住民税", other: "その他控除", week_start: "週の起算日", holiday_rule: "法定休日の決め方", rounding: "丸め規則" };
const WEEKDAYS = ["日曜", "月曜", "火曜", "水曜", "木曜", "金曜", "土曜"];
const ROUNDING_MODE_JA: Record<string, string> = { round: "四捨五入", floor: "切り捨て", ceil: "切り上げ" };
const ROUNDING_SCOPE_JA: Record<string, string> = { month_item: "月内の項目ごとに合算してから1回丸める", day_item: "日ごと・項目ごとに丸めてから合算する" };
type Rules = { configured: boolean; missing: string[]; rule: { weekStartDay: number | null; holidayRule: string | null; legalHolidayWeekday: number | null; roundingMode: string; roundingScope: string } | null; holidays: { date: string; kind: string }[] };

const PAYROLL_WORKSPACE_TABS = new Set(["rules", "setup", "calc", "out", "private"]);

function currentMonth() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" }).slice(0, 7);
}

/**
 * grantedManager: 給与管理の明示付与がある店長。給与の入力・計算・出力と個人情報だけを出す
 * (通勤手当・必要人数・公開範囲・QR・招待は店長の画面にあり担当店舗の範囲で使う。通知の管理は給与担当のみ)。
 */
export function PayrollApp({ grantedManager = false }: { grantedManager?: boolean }) {
  const [month, setMonth] = useState(currentMonth());
  return (
    <ManagementMenu
      filters={
        <Section title="対象期間(給与月)">
          <Field label="対象年月" htmlFor="pay-month"><Input id="pay-month" type="month" className="max-w-48" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></Field>
        </Section>
      }
      tabs={[
        { value: "rules", label: "計算ルール", content: <RulesPanel key={`r${month}`} month={month} /> },
        { value: "setup", label: "条件・控除", content: <SetupPanel key={`s${month}`} month={month} /> },
        { value: "commute", label: "通勤手当申請", content: <CommuteApprovals /> },
        { value: "calc", label: "給与計算", content: <CalcPanel key={`c${month}`} month={month} /> },
        { value: "out", label: "出力", content: <OutputPanel key={`o${month}`} month={month} /> },
        { value: "staffing", label: "必要人数", content: <StaffingEditor /> },
        { value: "visibility", label: "シフト公開範囲", content: <ShiftVisibilityPanel /> },
        { value: "qr", label: "打刻QR表示", content: <PunchDisplayPanel /> },
        { value: "private", label: "個人情報(年末調整)", content: <PrivateProfilesPanel /> },
        { value: "accounts", label: "アカウント招待", content: <AccountsPanel isPayroll /> },
        { value: "notify", label: "通知", content: <NotificationAdminPanel /> },
      ].filter((t) => !grantedManager || PAYROLL_WORKSPACE_TABS.has(t.value))}
    />
  );
}

function RulesPanel({ month }: { month: string }) {
  const [rules, setRules] = useState<Rules | null>(null);
  const [form, setForm] = useState({ weekStartDay: "", holidayRule: "", legalHolidayWeekday: "", roundingMode: "round", roundingScope: "month_item" });
  const [hol, setHol] = useState({ date: `${month}-01`, kind: "legal" });
  const rAct = useAction();
  const hAct = useAction();
  const load = useCallback(async () => {
    const r = await api<Rules>(`payroll/rules?month=${month}`);
    if (r.ok) {
      setRules(r.data);
      const x = r.data.rule;
      if (x) setForm({ weekStartDay: x.weekStartDay == null ? "" : String(x.weekStartDay), holidayRule: x.holidayRule ?? "", legalHolidayWeekday: x.legalHolidayWeekday == null ? "" : String(x.legalHolidayWeekday), roundingMode: x.roundingMode, roundingScope: x.roundingScope });
    }
  }, [month]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  if (!rules) return <p className="text-sm">読み込み中…</p>;
  async function saveRule(ev: React.FormEvent) {
    ev.preventDefault();
    const r = await rAct.run(() => api("payroll/rules", { method: "POST", body: {
      weekStartDay: Number(form.weekStartDay), holidayRule: form.holidayRule,
      legalHolidayWeekday: form.holidayRule === "weekday" ? Number(form.legalHolidayWeekday) : null,
      roundingMode: form.roundingMode, roundingScope: form.roundingScope,
    } }), "計算ルールを保存しました");
    if (r.ok) await load();
  }
  async function saveHoliday(kind: string, date = hol.date) {
    const r = await hAct.run(() => api("payroll/holiday", { method: "POST", body: { date, kind } }), kind === "none" ? "休日の指定を取り消しました" : "休日を保存しました");
    if (r.ok) await load();
  }
  const canSave = form.weekStartDay !== "" && form.holidayRule !== "" && (form.holidayRule !== "weekday" || form.legalHolidayWeekday !== "");
  return (
    <>
      <Section title="給与計算ルール">
        <p className="mb-2 flex flex-wrap items-center gap-2 text-sm" data-testid="rule-status">
          {rules.configured ? <StateBadge kind="ok">設定済み</StateBadge> : <StateBadge kind="error">未設定: {rules.missing.map((m) => KIND_JA[m] ?? m).join("・")}(勤怠のある時給者は要確認で止まります)</StateBadge>}
        </p>
        <form onSubmit={saveRule} className="grid gap-2 sm:grid-cols-2">
          <Field label="週の起算日(週40時間の数え始め)" htmlFor="rule-week">
            <select id="rule-week" className={selectCls} value={form.weekStartDay} onChange={(e) => { setForm({ ...form, weekStartDay: e.target.value }); rAct.markUnsaved(); }}>
              <option value="">選択してください</option>
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          </Field>
          <Field label="法定休日の決め方" htmlFor="rule-holiday">
            <select id="rule-holiday" className={selectCls} value={form.holidayRule} onChange={(e) => { setForm({ ...form, holidayRule: e.target.value }); rAct.markUnsaved(); }}>
              <option value="">選択してください</option>
              <option value="weekday">毎週、指定した曜日が法定休日</option>
              <option value="dates">日付で指定した日だけが法定休日</option>
              <option value="employee">従業員ごとにシフトで指定</option>
            </select>
          </Field>
          {form.holidayRule === "employee" && <p className="text-sm text-muted-foreground sm:col-span-2">店長がシフト表で、従業員ごと・日付ごとに法定休日を指定します。その日にある勤務だけに休日割増(35%)を自動で加算し、下の共通の休日指定・曜日は使いません。勤務のあった週に指定がないと、要確認で確定できません。月給者は、給与条件に「休日労働の時給基準」を入れた勤務日だけ、その135%(+深夜の重なり25%)を月給に加えて自動計算します。基準が未設定のまま休日に働くと要確認になります。</p>}
          {form.holidayRule === "weekday" && (
            <Field label="法定休日の曜日" htmlFor="rule-holiday-wd">
              <select id="rule-holiday-wd" className={selectCls} value={form.legalHolidayWeekday} onChange={(e) => { setForm({ ...form, legalHolidayWeekday: e.target.value }); rAct.markUnsaved(); }}>
                <option value="">選択してください</option>
                {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </Field>
          )}
          <Field label="丸めの方式(円未満)" htmlFor="rule-mode">
            <select id="rule-mode" className={selectCls} value={form.roundingMode} onChange={(e) => { setForm({ ...form, roundingMode: e.target.value }); rAct.markUnsaved(); }}>
              {Object.entries(ROUNDING_MODE_JA).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Field>
          <Field label="丸めの単位" htmlFor="rule-scope">
            <select id="rule-scope" className={selectCls} value={form.roundingScope} onChange={(e) => { setForm({ ...form, roundingScope: e.target.value }); rAct.markUnsaved(); }}>
              {Object.entries(ROUNDING_SCOPE_JA).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Field>
          <div className="flex items-end"><Button type="submit" className="w-full" disabled={!canSave || rAct.phase === "saving"}>計算ルールを保存</Button></div>
        </form>
        <StatusLine phase={rAct.phase} message={rAct.message} />
        <ul className="mt-3 list-disc pl-5 text-sm text-muted-foreground" data-testid="rule-summary">
          <li>基本賃金=時給×全実働時間。時間外・深夜・休日は割増分だけを別に加算します。</li>
          <li>法定時間外=法定休日以外の「1日8時間超」+「週40時間超」(日で数えた分は週で再計上しません)。割増25%、当月の累計60時間を超えた部分は50%。</li>
          <li>法定休日の労働は割増35%(時間外・週40時間・月60時間の累計には入れません)。深夜(22:00〜翌5:00)は別に25%。所定休日は通常の勤務日として扱います。</li>
          <li>現在の丸め: {rules.rule ? `${ROUNDING_MODE_JA[rules.rule.roundingMode] ?? rules.rule.roundingMode} / ${ROUNDING_SCOPE_JA[rules.rule.roundingScope] ?? rules.rule.roundingScope}` : "未設定"}</li>
        </ul>
      </Section>
      <Section title={`共通の休日指定(${month})`}>
        <p className="mb-2 text-sm text-muted-foreground">曜日ルールより優先されます。振替で法定休日が動いた日や、法定ではない所定休日を区別して指定します。</p>
        <div className="grid items-end gap-2 sm:grid-cols-4">
          <Field label="日付" htmlFor="hol-date"><Input id="hol-date" type="date" value={hol.date} onChange={(e) => setHol({ ...hol, date: e.target.value })} /></Field>
          <Field label="区分" htmlFor="hol-kind">
            <select id="hol-kind" className={selectCls} value={hol.kind} onChange={(e) => setHol({ ...hol, kind: e.target.value })}>
              <option value="legal">法定休日</option>
              <option value="scheduled">所定休日(法定ではない)</option>
            </select>
          </Field>
          <Button className="h-10" variant="outline" onClick={() => saveHoliday(hol.kind)} disabled={hAct.phase === "saving"}>この日を指定する</Button>
        </div>
        <StatusLine phase={hAct.phase} message={hAct.message} />
        <ul className="mt-2 divide-y divide-border rounded-md border border-border text-sm" data-testid="holiday-list">
          {rules.holidays.length === 0 ? <li className="px-3 py-2 text-muted-foreground">個別の指定はありません</li> : rules.holidays.map((h) => (
            <li key={h.date} className="flex items-center justify-between gap-2 px-3 py-2">
              <span>{h.date} <StateBadge kind={h.kind === "legal" ? "warn" : "info"}>{h.kind === "legal" ? "法定休日" : "所定休日"}</StateBadge></span>
              <Button size="sm" variant="outline" onClick={() => saveHoliday("none", h.date)} aria-label={`${h.date}の指定を取り消す`}>取り消す</Button>
            </li>
          ))}
        </ul>
      </Section>
    </>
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
      <PayrollCsvImport month={month} onSaved={load} />
      {list.map((e) => <EmployeeSetup key={e.employeeId} e={e} month={month} onSaved={load} />)}
    </>
  );
}

function EmployeeSetup({ e, month, onSaved }: { e: Setup; month: string; onSaved: () => Promise<void> }) {
  const [term, setTerm] = useState({ effectiveFrom: `${month}-01`, payType: "hourly", hourlyWage: "", monthlyAmount: "", commuteAllowance: "0", fixedOvertimeAmount: "0" });
  const [method, setMethod] = useState<string | undefined>();
  const savedTerm = e.payTerms.find((t) => t.effectiveFrom === term.effectiveFrom);
  const savedMethod = savedTerm?.previewPaymentMethod ?? "";
  // 休日労働の時給基準(円の小数で入力、保存は1/100円の整数)。触っていなければ送らず、保存済みの値を保つ
  const [basis, setBasis] = useState<string | undefined>();
  const basisText = basis ?? centsToYenText(savedTerm?.holidayBasisCents);
  const [basisError, setBasisError] = useState("");
  const [otInput, setOtInput] = useState(e.overtimeInput == null ? "" : String(e.overtimeInput));
  const oAct = useAction();
  const [ded, setDed] = useState<Record<string, { state: string; amount: string }>>({});
  const tAct = useAction();
  const dAct = useAction();
  async function saveTerm(ev: React.FormEvent) {
    ev.preventDefault();
    let holidayBasisCents: number | null | undefined;
    if (term.payType === "monthly" && basis !== undefined) {
      holidayBasisCents = parseYenToCents(basis);
      if (holidayBasisCents === undefined) { setBasisError("休日労働の時給基準は、円の小数第2位まで(1円〜100万円)で入力してください"); return; }
    }
    setBasisError("");
    const body = {
      holidayBasisCents,
      employeeId: e.employeeId, effectiveFrom: term.effectiveFrom, payType: term.payType,
      hourlyWage: term.payType === "hourly" ? Number(term.hourlyWage) : null, monthlyAmount: term.payType === "monthly" ? Number(term.monthlyAmount) : null,
      commuteAllowance: Number(term.commuteAllowance || 0), fixedOvertimeAmount: term.payType === "monthly" ? Number(term.fixedOvertimeAmount || 0) : 0,
      previewPaymentMethod: method === undefined ? undefined : method || null,
    };
    const r = await tAct.run(() => api("payroll/pay-term", { method: "POST", body }), "給与条件を保存しました");
    if (r.ok) { setBasis(undefined); await onSaved(); }
  }
  async function saveOt() {
    const r = await oAct.run(() => api("payroll/overtime-input", { method: "POST", body: { employeeId: e.employeeId, targetMonth: month, amount: Number(otInput) } }), "時間外の実績額を承認しました");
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
        <ul className="mb-2 text-sm">{e.payTerms.map((t) => <li key={t.effectiveFrom}>{t.effectiveFrom}〜 {t.payType === "hourly" ? `時給${yen(t.hourlyWage ?? 0)}` : `月給${yen(t.monthlyAmount ?? 0)}`} / 通勤手当{yen(t.commuteAllowance)}{t.payType === "monthly" && ` / 固定残業代${yen(t.fixedOvertimeAmount)}(法定時間外のみ対象)`}{t.payType === "monthly" && ` / 休日労働の時給基準${t.holidayBasisCents == null ? "未設定" : `${centsToYenText(t.holidayBasisCents)}円`}`}</li>)}</ul>
      )}
      <form onSubmit={saveTerm} className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Field label="適用日" htmlFor={`t-from-${e.employeeId}`}><Input id={`t-from-${e.employeeId}`} type="date" value={term.effectiveFrom} onChange={(ev) => { setTerm({ ...term, effectiveFrom: ev.target.value }); setMethod(undefined); setBasis(undefined); setBasisError(""); tAct.markUnsaved(); }} required /></Field>
        <Field label="区分" htmlFor={`t-type-${e.employeeId}`}>
          <select id={`t-type-${e.employeeId}`} className={selectCls} value={term.payType} onChange={(ev) => { setTerm({ ...term, payType: ev.target.value }); tAct.markUnsaved(); }}><option value="hourly">時給</option><option value="monthly">月給</option></select>
        </Field>
        {term.payType === "hourly"
          ? <Field label="時給(円)" htmlFor={`t-w-${e.employeeId}`}><Input id={`t-w-${e.employeeId}`} type="number" min={1} inputMode="numeric" value={term.hourlyWage} onChange={(ev) => { setTerm({ ...term, hourlyWage: ev.target.value }); tAct.markUnsaved(); }} required /></Field>
          : <Field label="月給(円)" htmlFor={`t-m-${e.employeeId}`}><Input id={`t-m-${e.employeeId}`} type="number" min={1} inputMode="numeric" value={term.monthlyAmount} onChange={(ev) => { setTerm({ ...term, monthlyAmount: ev.target.value }); tAct.markUnsaved(); }} required /></Field>}
        {term.payType === "monthly" && (
          <Field label="固定残業代(円・法定時間外のみ)" htmlFor={`t-f-${e.employeeId}`}><Input id={`t-f-${e.employeeId}`} type="number" min={0} inputMode="numeric" value={term.fixedOvertimeAmount} onChange={(ev) => { setTerm({ ...term, fixedOvertimeAmount: ev.target.value }); tAct.markUnsaved(); }} /></Field>
        )}
        {term.payType === "monthly" && (
          <Field label="休日労働の時給基準(円・小数第2位まで・任意)" htmlFor={`t-hb-${e.employeeId}`}>
            <Input id={`t-hb-${e.employeeId}`} type="text" inputMode="decimal" autoComplete="off" placeholder="例 1250.50" value={basisText} aria-invalid={basisError ? true : undefined} aria-describedby={`t-hb-note-${e.employeeId}`}
              onChange={(ev) => { setBasis(ev.target.value); setBasisError(""); tAct.markUnsaved(); }} />
            <p id={`t-hb-note-${e.employeeId}`} className="text-xs text-muted-foreground">従業員ごとの法定休日の勤務に、この時給の135%(+深夜の重なり25%)を月給に加えて支給します。月給から推定せず、未設定のまま休日に働くと確定できません。空にして保存すると消します。</p>
            {basisError && <p role="alert" className="text-xs text-error-text">{basisError}</p>}
          </Field>
        )}
        <Field label="従来の通勤手当(円)" htmlFor={`t-c-${e.employeeId}`}>
          <Input id={`t-c-${e.employeeId}`} type="number" min={0} inputMode="numeric" value={term.commuteAllowance} onChange={(ev) => { setTerm({ ...term, commuteAllowance: ev.target.value }); tAct.markUnsaved(); }} />
          <p className="text-xs text-muted-foreground">申請方式に切り替える場合は0円に設定してください。</p>
        </Field>
        <Field label="支給見込みの表示" htmlFor={`t-method-${e.employeeId}`}>
          <select id={`t-method-${e.employeeId}`} className={selectCls} value={method ?? savedMethod} onChange={(ev) => { setMethod(ev.target.value); tAct.markUnsaved(); }}>
            <option value="">手取り見込み</option><option value="transfer">振込見込み</option><option value="cash">手渡し見込み</option>
          </select>
        </Field>
        <div className="flex items-end"><Button type="submit" variant="outline" className="w-full" disabled={tAct.phase === "saving"}>条件を保存</Button></div>
      </form>
      <StatusLine phase={tAct.phase} message={tAct.message} />
      <div className="mt-3">
        <PayPreviewDetails key={month} path={`payroll/employee-pay-preview?employeeId=${encodeURIComponent(e.employeeId)}&month=${month}`} />
      </div>

      {e.monthly && e.fixedOvertimeAmount > 0 && (
        <div className="mt-3 rounded-md border border-border p-2 text-sm" data-testid="ot-input">
          <h3 className="font-semibold">{month} の時間外実績額(月次入力・承認が必要)</h3>
          <p className="my-1 text-xs text-muted-foreground">法定時間外のみが対象です(深夜・休日の割増は含めません)。固定残業代{yen(e.fixedOvertimeAmount)}を超えた分は超過として支給します。0円も承認として入力できます。</p>
          <p className="mb-1">{e.overtimeInput == null ? <StateBadge kind="error">未承認(確定できません)</StateBadge> : <StateBadge kind="ok">承認済み {yen(e.overtimeInput)}(超過 {yen(Math.max(0, e.overtimeInput - e.fixedOvertimeAmount))})</StateBadge>}</p>
          <div className="grid grid-cols-[1fr_auto] gap-2 sm:grid-cols-[12rem_auto]">
            <Input aria-label={`${e.name}の法定時間外の実績額`} type="number" min={0} inputMode="numeric" value={otInput} onChange={(ev) => { setOtInput(ev.target.value); oAct.markUnsaved(); }} />
            <Button size="sm" className="h-10" variant="outline" disabled={otInput === "" || oAct.phase === "saving"} onClick={saveOt}>承認して保存</Button>
          </div>
          <StatusLine phase={oAct.phase} message={oAct.message} />
        </div>
      )}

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
                    {l.flags.map((f) => <StateBadge key={f.code} kind={f.code === "no_attendance" ? "warn" : "error"}>要確認: {FLAG_LABELS[f.code] ?? f.code}{f.kinds ? `(${f.kinds.map((k) => KIND_JA[k] ?? (f.code === "legal_holiday_unset" ? `${dayLabel(k)}からの週` : k)).join("・")})` : ""}</StateBadge>)}
                  </span>
                </div>
                <dl className="mt-1 grid grid-cols-2 gap-x-2 gap-y-1 text-xs sm:grid-cols-4">
                  <div><dt className="text-muted-foreground">勤務</dt><dd className="tabular-nums">{l.workDays}日 / {minutesLabel(l.workMinutes)}</dd></div>
                  <div><dt className="text-muted-foreground">時間外・深夜・休日</dt><dd className="tabular-nums" data-testid="line-minutes">{l.overtimeMinutes}分(60時間超{l.overtimeOver60Minutes}分) / {l.nightMinutes}分 / {l.holidayMinutes}分</dd></div>
                  <div><dt className="text-muted-foreground">総支給</dt><dd className="tabular-nums">{yen(l.totalPayment)}</dd></div>
                  <div><dt className="text-muted-foreground">控除</dt><dd className="tabular-nums">{yen(l.totalDeduction)}</dd></div>
                  <div><dt className="text-muted-foreground">差引支給</dt><dd className="font-bold tabular-nums">{yen(l.netPayment)}</dd></div>
                  <div><dt className="text-muted-foreground">今回の振込</dt><dd className="tabular-nums">{yen(l.payableDelta)}</dd></div>
                </dl>
                <PayBreakdown l={l} />
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

/** 支給内訳。確定版・明細PDF・振込一覧と同じ値。内訳の合計=総支給 */
function PayBreakdown({ l }: { l: Line }) {
  const rows: [string, number][] = [
    [l.payType === "monthly" ? "基本給(月給)" : "基本賃金(時給×全実働時間)", l.baseSalary],
    ["法定時間外割増" + (l.overtimeOver60Allowance > 0 ? `(うち月60時間超50%分 ${yen(l.overtimeOver60Allowance)})` : "(25%)"), l.overtimeAllowance],
    [l.payType === "monthly" ? "法定休日手当(135%)" : "法定休日割増(35%)", l.holidayAllowance],
    ["深夜割増(25%)", l.nightAllowance],
    [l.fixedOvertimeAmount > 0 ? "固定残業代(固定分)" : "時間外手当(承認済み実績額)", l.fixedOvertimeAmount > 0 ? l.fixedOvertimeAmount : l.fixedOvertimeExcess],
    ["固定残業代 超過分", l.fixedOvertimeAmount > 0 ? l.fixedOvertimeExcess : 0],
    ["通勤手当", l.commuteAllowance],
  ];
  return (
    <details className="mt-2 text-xs" data-testid="pay-breakdown">
      <summary className="cursor-pointer font-medium">支給内訳を見る(合計 {yen(l.totalPayment)})</summary>
      <ul className="mt-1 divide-y divide-border rounded-md border border-border">
        {rows.filter(([, n]) => n !== 0).map(([label, n]) => <li key={label} className="flex justify-between gap-2 px-2 py-1"><span>{label}</span><span className="tabular-nums">{yen(n)}</span></li>)}
        {l.fixedOvertimeAmount > 0 && <li className="flex justify-between gap-2 px-2 py-1 text-muted-foreground"><span>時間外の実績額(承認済み)</span><span className="tabular-nums">{yen(l.overtimeTargetAmount)}</span></li>}
      </ul>
    </details>
  );
}

function OutputPanel({ month }: { month: string }) {
  const [runs, setRuns] = useState<RunItem[]>([]);
  const [runId, setRunId] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [tl, setTl] = useState<Transfer | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);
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
          <Button type="button" variant="outline" className="h-12" onClick={async () => { setCsvError(null); const r = await downloadWithStepUp(`payroll/transfer-csv?id=${encodeURIComponent(runId)}`, "transfer.csv"); if (!r.ok) setCsvError(r.error); }}>振込一覧CSVをダウンロード</Button>
        </div>
        {csvError && <p role="alert" className="mt-2 text-sm text-error-text">失敗: {csvError}</p>}
        <p className="mt-1 text-xs text-muted-foreground">振込一覧CSVは口座番号を含むため、ダウンロード前に認証アプリのコードの確認があります。</p>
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

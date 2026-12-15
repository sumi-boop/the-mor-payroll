"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, Section, StateBadge, StatusLine, TabShell, api, dayLabel, hhmm, jstDay, minutesLabel, selectCls, useAction } from "../kit";

type StoreInfo = { id: string; name: string; requiredHeadcount: number; periods: { id: string; startDate: string; endDate: string; status: string; publishedVersion: number }[] };
type Board = {
  period: { id: string; storeId: string; storeName: string; startDate: string; endDate: string; status: string; publishedVersion: number };
  members: { employeeId: string; name: string; kind: string }[];
  preferences: { employeeId: string; date: string; kind: string; startTime: string | null; endTime: string | null; note: string | null }[];
  fixedShifts: { employeeId: string; weekday: number; startTime: string; endTime: string }[];
  assignments: { id: string; employeeId: string; date: string; startAt: string; endAt: string }[];
  days: { date: string; assigned: number; required: number; shortage: number }[];
};
type ChangeLog = { id: string; action: string; employeeName: string; date: string | null; before: { startAt: string; endAt: string } | null; after: { startAt: string; endAt: string } | null; version: number; reason: string | null; createdAt: string };
type Row = {
  employeeId: string; employeeName: string; workDate: string; shiftStart: string | null; shiftEnd: string | null;
  clockIn: string | null; clockOut: string | null; breakMinutes: number; workMinutes: number; nightMinutes: number;
  overnight: boolean; support: boolean; source: string; diffMinutes: number | null; issues: string[]; closed: boolean;
};
type AttBoard = {
  rows: Row[];
  pendingCorrections: { id: string; employeeName: string; workDate: string; reason: string; proposedClockIn: string | null; proposedClockOut: string | null; proposedBreakMinutes: number | null }[];
  closes: { id: string; periodStart: string; periodEnd: string; closedAt: string }[];
  summary: { needsReview: number; noPunch: number; total: number };
};

export function ManagerApp() {
  const [stores, setStores] = useState<StoreInfo[] | null>(null);
  const [storeId, setStoreId] = useState("");
  const [periodId, setPeriodId] = useState("");
  const loadStores = useCallback(async () => {
    const r = await api<StoreInfo[]>("manager/stores");
    if (r.ok) {
      setStores(r.data);
      setStoreId((cur) => cur || r.data[0]?.id || "");
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadStores();
  }, [loadStores]);

  const store = stores?.find((s) => s.id === storeId);
  const period = store?.periods.find((p) => p.id === periodId) ?? store?.periods[0];
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPeriodId(store?.periods[0]?.id ?? "");
  }, [storeId, store?.periods]);

  if (!stores) return <p className="text-sm">読み込み中…</p>;
  if (stores.length === 0) return <p className="text-sm text-muted-foreground">担当店舗がありません</p>;
  return (
    <div className="flex flex-col gap-3">
      <Section title="店舗と期間(対象期間)">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="店舗" htmlFor="mgr-store">
            <select id="mgr-store" className={selectCls} value={storeId} onChange={(e) => setStoreId(e.target.value)}>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}(必要{s.requiredHeadcount}人/日)</option>)}
            </select>
          </Field>
          <Field label="シフト期間" htmlFor="mgr-period">
            <select id="mgr-period" className={selectCls} value={period?.id ?? ""} onChange={(e) => setPeriodId(e.target.value)} disabled={!store?.periods.length}>
              {store?.periods.length ? store.periods.map((p) => <option key={p.id} value={p.id}>{p.startDate}〜{p.endDate}({p.status === "published" ? `公開済み第${p.publishedVersion}版` : "作成中"})</option>) : <option value="">期間がありません</option>}
            </select>
          </Field>
        </div>
        <NewPeriod storeId={storeId} onCreated={async () => { await loadStores(); }} />
      </Section>
      {period && (
        <TabShell
          tabs={[
            { value: "shift", label: "シフト作成", content: <ShiftBuilder key={period.id} periodId={period.id} onChanged={loadStores} /> },
            { value: "att", label: "勤怠確認", content: <Attendance key={`a${period.id}`} storeId={storeId} period={period} /> },
            { value: "fix", label: "修正申請", content: <Corrections key={`c${period.id}`} storeId={storeId} period={period} /> },
            { value: "close", label: "勤怠締め", content: <Closing key={`x${period.id}`} storeId={storeId} period={period} /> },
          ]}
        />
      )}
    </div>
  );
}

function NewPeriod({ storeId, onCreated }: { storeId: string; onCreated: () => Promise<void> }) {
  const [f, setF] = useState({ startDate: "", endDate: "" });
  const act = useAction();
  async function create(e: React.FormEvent) {
    e.preventDefault();
    const r = await act.run(() => api("manager/periods", { method: "POST", body: { storeId, ...f } }), "期間を作成しました");
    if (r.ok) await onCreated();
  }
  return (
    <form onSubmit={create} className="mt-3 grid items-end gap-2 sm:grid-cols-3">
      <Field label="新しい期間の開始日" htmlFor="np-start"><Input id="np-start" type="date" value={f.startDate} required onChange={(e) => { setF({ ...f, startDate: e.target.value }); act.markUnsaved(); }} /></Field>
      <Field label="終了日" htmlFor="np-end"><Input id="np-end" type="date" value={f.endDate} required onChange={(e) => { setF({ ...f, endDate: e.target.value }); act.markUnsaved(); }} /></Field>
      <Button type="submit" variant="outline" className="h-10" disabled={act.phase === "saving"}>期間を作成</Button>
      <div className="sm:col-span-3"><StatusLine phase={act.phase} message={act.message} /></div>
    </form>
  );
}

function ShiftBuilder({ periodId, onChanged }: { periodId: string; onChanged: () => Promise<void> }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [logs, setLogs] = useState<ChangeLog[]>([]);
  const [f, setF] = useState({ employeeId: "", date: "", startTime: "10:00", endTime: "19:00", reason: "" });
  const act = useAction();
  const load = useCallback(async () => {
    const [b, l] = await Promise.all([api<Board>(`manager/board?periodId=${periodId}`), api<ChangeLog[]>(`manager/changes?periodId=${periodId}`)]);
    if (b.ok) {
      setBoard(b.data);
      setF((cur) => ({ ...cur, employeeId: cur.employeeId || b.data.members[0]?.employeeId || "", date: cur.date || b.data.period.startDate }));
    }
    if (l.ok) setLogs(l.data);
  }, [periodId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  const nameOf = useMemo(() => new Map(board?.members.map((m) => [m.employeeId, m.name])), [board]);
  if (!board) return <p className="text-sm">読み込み中…</p>;
  const published = board.period.status === "published";

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const r = await act.run(() => api("manager/assignments", { method: "POST", body: { periodId, ...f, reason: f.reason || undefined } }), published ? "変更しました(新しい版を公開・履歴に保存)" : "シフトを保存しました(未公開)");
    if (r.ok) { setF((c) => ({ ...c, reason: "" })); await load(); await onChanged(); }
  }
  async function remove(employeeId: string, date: string) {
    const reason = published ? window.prompt("公開後の削除の理由を入力してください") : undefined;
    if (published && !reason) return;
    const r = await act.run(() => api("manager/assignments/delete", { method: "POST", body: { periodId, employeeId, date, reason } }), "削除しました");
    if (r.ok) { await load(); await onChanged(); }
  }
  async function simple(path: string, ok: string) {
    const r = await act.run(() => api(path, { method: "POST", body: { periodId } }), ok);
    if (r.ok) { await load(); await onChanged(); }
  }

  return (
    <>
      <Section title="シフトの作成と公開">
        <p className="mb-2 flex flex-wrap items-center gap-2 text-sm">
          状態: {published ? <StateBadge kind="done">公開済み 第{board.period.publishedVersion}版</StateBadge> : <StateBadge kind="warn">作成中(未公開)</StateBadge>}
        </p>
        <form onSubmit={save} className="grid gap-2 sm:grid-cols-5">
          <Field label="従業員" htmlFor="sh-emp" className="sm:col-span-2">
            <select id="sh-emp" className={selectCls} value={f.employeeId} onChange={(e) => { setF({ ...f, employeeId: e.target.value }); act.markUnsaved(); }}>
              {board.members.map((m) => <option key={m.employeeId} value={m.employeeId}>{m.name}{m.kind === "support" ? "(応援)" : ""}</option>)}
            </select>
          </Field>
          <Field label="日付" htmlFor="sh-date"><Input id="sh-date" type="date" min={board.period.startDate} max={board.period.endDate} value={f.date} onChange={(e) => { setF({ ...f, date: e.target.value }); act.markUnsaved(); }} required /></Field>
          <Field label="開始" htmlFor="sh-start"><Input id="sh-start" type="time" value={f.startTime} onChange={(e) => { setF({ ...f, startTime: e.target.value }); act.markUnsaved(); }} required /></Field>
          <Field label="終了(開始以前は翌日)" htmlFor="sh-end"><Input id="sh-end" type="time" value={f.endTime} onChange={(e) => { setF({ ...f, endTime: e.target.value }); act.markUnsaved(); }} required /></Field>
          {published && (
            <Field label="変更理由(公開後は必須)" htmlFor="sh-reason" className="sm:col-span-5"><Input id="sh-reason" value={f.reason} maxLength={200} onChange={(e) => { setF({ ...f, reason: e.target.value }); act.markUnsaved(); }} /></Field>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-5">
            <Button type="submit" disabled={act.phase === "saving"}>シフトを保存</Button>
            {!published && <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => simple("manager/apply-fixed", "固定勤務を反映しました")}>固定勤務を反映</Button>}
            <Button type="button" variant="secondary" disabled={act.phase === "saving"} onClick={() => simple("manager/publish", published ? "新しい版を公開しました" : "公開しました")}>{published ? "再公開" : "公開する"}</Button>
          </div>
        </form>
        <StatusLine phase={act.phase} message={act.message} />
      </Section>

      <Section title="日別の人数・希望・シフト">
        <ul className="flex flex-col gap-2">
          {board.days.map((d) => (
            <li key={d.date} className="rounded-md border border-border p-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-semibold">{dayLabel(d.date)}</span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums">{d.assigned}/{d.required}人</span>
                  {d.shortage > 0 ? <StateBadge kind="error">不足{d.shortage}人</StateBadge> : <StateBadge kind="ok">充足</StateBadge>}
                </span>
              </div>
              {board.assignments.filter((a) => a.date === d.date).map((a) => (
                <div key={a.id} className="mt-1 flex items-center justify-between gap-2">
                  <span>{nameOf.get(a.employeeId)} {hhmm(a.startAt)}〜{hhmm(a.endAt)}{jstDay(a.startAt) !== jstDay(a.endAt) && <span className="ml-1 text-xs text-warn-text">(翌日まで)</span>}</span>
                  <Button size="sm" variant="ghost" aria-label={`${nameOf.get(a.employeeId)} ${dayLabel(d.date)}のシフトを削除`} onClick={() => remove(a.employeeId, d.date)}>削除</Button>
                </div>
              ))}
              {board.preferences.filter((p) => p.date === d.date).map((p) => (
                <p key={p.employeeId} className="mt-1 text-xs text-muted-foreground">
                  希望: {nameOf.get(p.employeeId)} {p.kind === "off" ? "休み希望" : `${p.startTime}〜${p.endTime}`}
                </p>
              ))}
            </li>
          ))}
        </ul>
      </Section>

      <Section title="公開後の変更履歴">
        {logs.length === 0 ? <p className="text-sm text-muted-foreground">履歴はありません</p> : (
          <ul className="flex flex-col gap-2 text-sm">
            {[...logs].reverse().map((l) => (
              <li key={l.id} className="rounded-md border border-border p-2">
                <div className="flex flex-wrap justify-between gap-1">
                  <span className="font-semibold">{{ create: "追加", update: "変更", delete: "削除", publish: "公開" }[l.action] ?? l.action}{l.employeeName && `: ${l.employeeName}`}{l.date && ` ${dayLabel(l.date)}`}</span>
                  <span className="text-muted-foreground">第{l.version}版</span>
                </div>
                {l.before && <p className="text-xs">変更前 {hhmm(l.before.startAt)}〜{hhmm(l.before.endAt)}</p>}
                {l.after && <p className="text-xs">変更後 {hhmm(l.after.startAt)}〜{hhmm(l.after.endAt)}</p>}
                {l.reason && <p className="break-words text-xs">理由: {l.reason}</p>}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

const ISSUE_LABEL: Record<string, string> = { clock_out_missing: "退勤の打刻漏れ", break_open: "休憩終了の打刻漏れ", no_punch: "打刻なし", pending_correction: "修正申請の確認待ち" };

function useAttendance(storeId: string, period: { startDate: string; endDate: string }) {
  const [data, setData] = useState<AttBoard | null>(null);
  const load = useCallback(async () => {
    const r = await api<AttBoard>(`manager/attendance?storeId=${storeId}&from=${period.startDate}&to=${period.endDate}`);
    if (r.ok) setData(r.data);
  }, [storeId, period.startDate, period.endDate]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  return { data, load };
}

function Attendance({ storeId, period }: { storeId: string; period: { startDate: string; endDate: string } }) {
  const { data } = useAttendance(storeId, period);
  if (!data) return <p className="text-sm">読み込み中…</p>;
  return (
    <Section title="シフトと実績の差・漏れ・日またぎ・応援">
      <p className="mb-2 text-sm">確認待ち <b data-testid="needs-review">{data.summary.needsReview}</b>件 / 打刻なし {data.summary.noPunch}件 / 全{data.summary.total}件</p>
      {data.rows.length === 0 ? <p className="text-sm text-muted-foreground">この期間の勤怠はありません</p> : (
        <ul className="flex flex-col gap-2">
          {data.rows.map((r) => (
            <li key={`${r.employeeId}${r.workDate}`} className="rounded-md border border-border p-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-semibold">{r.employeeName} {dayLabel(r.workDate)}</span>
                <span className="flex flex-wrap gap-1">
                  {r.overnight && <StateBadge kind="info">日またぎ</StateBadge>}
                  {r.support && <StateBadge kind="info">応援</StateBadge>}
                  {r.source === "correction" && <StateBadge kind="info">修正反映</StateBadge>}
                  {r.closed && <StateBadge kind="done">締め済み</StateBadge>}
                  {r.issues.map((i) => <StateBadge key={i} kind={i === "no_punch" ? "warn" : "error"}>{ISSUE_LABEL[i]}</StateBadge>)}
                </span>
              </div>
              <dl className="mt-1 grid grid-cols-2 gap-x-2 text-xs sm:grid-cols-4">
                <div><dt className="text-muted-foreground">シフト</dt><dd className="tabular-nums">{r.shiftStart ? `${hhmm(r.shiftStart)}〜${hhmm(r.shiftEnd)}` : "なし"}</dd></div>
                <div><dt className="text-muted-foreground">実績</dt><dd className="tabular-nums">{hhmm(r.clockIn)}〜{hhmm(r.clockOut)}</dd></div>
                <div><dt className="text-muted-foreground">休憩/労働</dt><dd className="tabular-nums">{r.breakMinutes}分 / {minutesLabel(r.workMinutes)}</dd></div>
                <div><dt className="text-muted-foreground">差(実績−シフト)</dt><dd className="tabular-nums">{r.diffMinutes == null ? "-" : `${r.diffMinutes > 0 ? "+" : ""}${r.diffMinutes}分`}</dd></div>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Corrections({ storeId, period }: { storeId: string; period: { startDate: string; endDate: string } }) {
  const { data, load } = useAttendance(storeId, period);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const act = useAction();
  async function decide(id: string, decision: "approve" | "reject") {
    const r = await act.run(() => api("manager/corrections/decide", { method: "POST", body: { id, decision, note: notes[id] || undefined } }), decision === "approve" ? "承認しました" : "却下しました");
    if (r.ok) await load();
  }
  if (!data) return <p className="text-sm">読み込み中…</p>;
  return (
    <Section title="修正申請の承認・却下">
      {data.pendingCorrections.length === 0 ? <p className="text-sm text-muted-foreground">確認待ちの申請はありません</p> : (
        <ul className="flex flex-col gap-3">
          {data.pendingCorrections.map((c) => (
            <li key={c.id} className="rounded-md border border-warn-field-border bg-warn-field/40 p-3 text-sm">
              <div className="flex justify-between gap-2"><span className="font-semibold">{c.employeeName} {dayLabel(c.workDate)}</span><StateBadge kind="warn">確認待ち</StateBadge></div>
              <p className="mt-1 text-xs">申請: 出勤 {c.proposedClockIn ? `${jstDay(c.proposedClockIn)} ${hhmm(c.proposedClockIn)}` : "変更なし"} / 退勤 {c.proposedClockOut ? `${jstDay(c.proposedClockOut)} ${hhmm(c.proposedClockOut)}` : "変更なし"}{c.proposedBreakMinutes != null && ` / 休憩${c.proposedBreakMinutes}分`}</p>
              <p className="mt-1 break-words">理由: {c.reason}</p>
              <Field label="コメント(却下は必須)" htmlFor={`note-${c.id}`} className="mt-2">
                <Input id={`note-${c.id}`} maxLength={200} value={notes[c.id] ?? ""} onChange={(e) => setNotes({ ...notes, [c.id]: e.target.value })} />
              </Field>
              <div className="mt-2 flex gap-2">
                <Button size="sm" disabled={act.phase === "saving"} onClick={() => decide(c.id, "approve")}>承認</Button>
                <Button size="sm" variant="destructive" disabled={act.phase === "saving"} onClick={() => decide(c.id, "reject")}>却下</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <StatusLine phase={act.phase} message={act.message} />
    </Section>
  );
}

function Closing({ storeId, period }: { storeId: string; period: { startDate: string; endDate: string } }) {
  const { data, load } = useAttendance(storeId, period);
  const act = useAction();
  async function close() {
    const r = await act.run(() => api<{ alreadyClosed: boolean; recordCount: number }>("manager/close", { method: "POST", body: { storeId, periodStart: period.startDate, periodEnd: period.endDate } }), "勤怠を締めました(確定)");
    if (r.ok) await load();
  }
  if (!data) return <p className="text-sm">読み込み中…</p>;
  const closed = data.closes.some((c) => c.periodStart === period.startDate && c.periodEnd === period.endDate);
  return (
    <Section title="対象期間の勤怠を締める">
      <p className="text-sm">対象期間: {period.startDate}〜{period.endDate}</p>
      <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
        状態: {closed ? <StateBadge kind="done">締め済み</StateBadge> : data.summary.needsReview > 0 ? <StateBadge kind="error">要確認 {data.summary.needsReview}件</StateBadge> : <StateBadge kind="ok">締められます</StateBadge>}
      </p>
      {!closed && data.summary.needsReview > 0 && <p className="mt-1 text-sm text-error-text">打刻漏れ・修正申請の確認待ちを解消すると締められます。</p>}
      <Button className="mt-3 h-12 w-full sm:w-auto" disabled={closed || data.summary.needsReview > 0 || act.phase === "saving"} onClick={close}>この期間の勤怠を締める</Button>
      <StatusLine phase={act.phase} message={act.message} />
      {data.closes.length > 0 && (
        <div className="mt-3">
          <h3 className="text-sm font-semibold">締め履歴</h3>
          <ul className="mt-1 text-sm">{data.closes.map((c) => <li key={c.id}>{c.periodStart}〜{c.periodEnd}</li>)}</ul>
        </div>
      )}
    </Section>
  );
}

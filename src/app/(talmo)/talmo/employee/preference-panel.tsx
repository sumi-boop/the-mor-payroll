"use client";

/**
 * 従業員の「希望提出」(スマホ向け): 月カレンダー → 日付をタップ → 勤務先と時刻を縦に入力 → 画面下部の「提出する」でまとめて提出。
 *  - 勤務先は、受付中のシフト期間(店舗+期間)から選ぶ。期間を切り替えても、編集中の内容は期間ごとに残る。
 *  - 前半/後半・月跨ぎの期間は、期間にかかる月を前後に切り替えて入力できる。期間外の日は選べない。
 *  - 状態は文字で示す: 提出済み / 編集中 / 未入力(色だけに頼らない)。休み希望も同じ流れで入力できる。
 *  - 提出するのは、保存済みと違う日だけ(API契約は従来のまま: POST employee/preferences { periodId, items })。
 *  - 通信に失敗しても入力内容は残り、そのまま再提出できる。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ShiftPattern } from "@/lib/talmo/shiftPatterns";
import { preferenceHoursError, preferenceHoursLabel, type PreferenceHours } from "@/lib/talmo/preference-hours";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  DEFAULT_END, DEFAULT_START, STATUS_LABEL, VIEW_LABEL, VIEW_MODES, adjacentAnchor, blockCells, blockOf, blockTitle, buildSubmit, clearSubmitted, crossesMidnight,
  dayStatus, effectiveEntry, entryLabel, initialAnchor, inPeriod, isDeadlinePassed, pruneEdits, savedMap, splitEditCount, validateEntry, weekHeader,
  type PrefEntry, type SavedPref, type ViewMode,
} from "@/lib/talmo/preferenceDraft";
import { Section, StatusLine, api, dayLabel, selectCls, todayJst, useAction } from "../kit";

type Period = {
  id: string; storeId: string; storeName: string; startDate: string; endDate: string; status: string; publishedVersion: number; submitDeadline: string | null;
  preferences: SavedPref[];
  preferenceHours: PreferenceHours | null;
  patterns: ShiftPattern[];
};
type Edits = Record<string, Record<string, PrefEntry>>; // 期間ID → 日付 → 入力(保存済みと違う分)

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const longDay = (d: string) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日(${WEEK[new Date(`${d}T00:00:00Z`).getUTCDay()]})`;
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const ymd = (d: string) => `${d.slice(0, 4)}/${md(d)}`;
/** 期間の短い表記。年を繰り返さない(M/D〜M/D)。複数年に跨ぐ期間、または今年以外の期間は年も付ける */
const rangeLabel = (start: string, end: string, thisYear: string) => {
  const crosses = start.slice(0, 4) !== end.slice(0, 4);
  if (crosses) return `${ymd(start)}〜${ymd(end)}`;
  if (start.slice(0, 4) !== thisYear) return `${start.slice(0, 4)}/${md(start)}〜${md(end)}`;
  return `${md(start)}〜${md(end)}`;
};
const fmtDeadline = (iso: string) =>
  new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function PreferencePanel() {
  const [periods, setPeriods] = useState<Period[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [periodId, setPeriodId] = useState("");
  const [edits, setEdits] = useState<Edits>({});
  // 表示の切り替え(1か月/半月/1週間)。入力内容(edits)は表示と無関係に期間ごとに持つので、切り替えても失われない
  const [mode, setMode] = useState<ViewMode>("month");
  const [anchorOf, setAnchorOf] = useState<Record<string, string>>({}); // 期間ID → 表示ブロックに含まれる日
  const [selected, setSelected] = useState<string | null>(null);
  const act = useAction();
  const editorRef = useRef<HTMLElement | null>(null);
  const today = todayJst();

  // 読み直しの成否を返す(提出後の読み直しが失敗しても、提出済みの表示は維持する)
  const load = useCallback(async (): Promise<boolean> => {
    const r = await api<Period[]>("employee/periods");
    if (r.ok) {
      setLoadError(null);
      setPeriods(r.data);
      setPeriodId((cur) => (r.data.some((p) => p.id === cur) ? cur : r.data.find((p) => p.status === "draft")?.id || r.data[0]?.id || ""));
      return true;
    }
    setLoadError(r.error);
    return false;
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // 締切の判定に使う現在時刻。描画中に Date.now() を呼ばず、定期更新するstateで持つ(0=未取得)
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 30_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, []);

  const period = periods?.find((p) => p.id === periodId);
  const saved = useMemo(() => savedMap(period?.preferences ?? []), [period]);
  const periodEdits = useMemo(() => (period ? pruneEdits(saved, edits[period.id] ?? {}) : {}), [period, saved, edits]);
  const anchor = period ? (anchorOf[period.id] ?? initialAnchor(period.startDate, period.endDate, today)) : "";
  const block = period ? blockOf(mode, anchor) : null;
  const locked = period?.status === "published";
  const changedCount = Object.keys(periodEdits).length;
  const pendingElsewhere = Object.entries(edits).filter(([id, e]) => id !== period?.id && Object.keys(e).length > 0).length;

  // 未提出の編集があるまま閉じる・再読み込みする前に確認する
  const hasEdits = changedCount > 0 || pendingElsewhere > 0;
  useEffect(() => {
    if (!hasEdits) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasEdits]);

  function setEntry(date: string, next: PrefEntry | null) {
    if (!period || locked) return;
    setEdits((cur) => {
      const mine = { ...(cur[period.id] ?? {}) };
      if (next) mine[date] = next;
      else delete mine[date];
      return { ...cur, [period.id]: mine };
    });
    act.markUnsaved();
  }

  function changeMode(next: ViewMode) {
    if (!period) return;
    setMode(next);
    // 選んでいる日(なければ今見ているブロックの日)を含むブロックへ切り替える
    if (selected) setAnchorOf((c) => ({ ...c, [period.id]: selected }));
  }

  function moveBlock(dir: -1 | 1) {
    if (!period || !block) return;
    const next = adjacentAnchor(block, dir);
    setAnchorOf((c) => ({ ...c, [period.id]: next }));
    setSelected(null);
  }

  function choosePeriod(id: string) {
    setPeriodId(id);
    setSelected(null);
    act.setPhase("idle");
    act.setMessage("");
  }

  function pick(date: string) {
    if (!period || !inPeriod(date, period.startDate, period.endDate)) return;
    setSelected((cur) => (cur === date ? null : date));
    // 開いた編集欄が画面外にならないよう、少し待って(描画後に)見える位置へ
    setTimeout(() => editorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 50);
  }

  async function submit() {
    if (!period || locked) return;
    const { items, invalid } = buildSubmit(saved, periodEdits, period.startDate, period.endDate);
    if (invalid) {
      setSelected(invalid.date);
      act.setPhase("error");
      act.setMessage(`失敗: ${dayLabel(invalid.date)} ${invalid.message}`);
      return;
    }
    if (items.length === 0) {
      act.setPhase("error");
      act.setMessage("失敗: 提出する変更がありません。日付をタップして、勤務希望か休み希望を入力してください");
      return;
    }
    for (const item of items) {
      if (item.kind === "off") continue;
      const message = preferenceHoursError(period.preferenceHours, item.startTime, item.endTime);
      if (!message) continue;
      setSelected(item.date);
      act.setPhase("error");
      act.setMessage(`失敗: ${dayLabel(item.date)} ${message}`);
      return;
    }
    const periodKey = period.id;
    const r = await act.run(
      () => api("employee/preferences", { method: "POST", body: { periodId: periodKey, items } }),
      `${items.length}日分を提出しました(保存済み)`
    );
    if (r.ok) {
      // 送った内容のままの編集だけを消す(送信中に変えた分は残す)。保存済みの最新はサーバーから読み直す
      setEdits((cur) => ({ ...cur, [periodKey]: clearSubmitted(cur[periodKey] ?? {}, items) }));
      // 読み直しに失敗しても「提出済み」の表示が消えないよう、送った内容を保存済みとして先に反映する
      setPeriods((cur) => cur && cur.map((p) => {
        if (p.id !== periodKey) return p;
        const sent = new Map<string, SavedPref>(items.map((it) => [it.date, { date: it.date, kind: it.kind, startTime: it.kind !== "off" ? it.startTime : null, endTime: it.kind !== "off" ? it.endTime : null }]));
        return { ...p, preferences: [...p.preferences.filter((x) => !sent.has(x.date)), ...sent.values()] };
      }));
      if (!(await load())) {
        act.setMessage(`${items.length}日分を提出しました(保存済み)。最新の状態の読み込みには失敗しました。表示は提出した内容のままです`);
      }
    } else if (r.status === 400 || r.status === 409) {
      await load();
    } else if (r.status === 0) {
      act.setMessage(`失敗: ${r.error}(入力内容は残っています。通信が戻ったら、もう一度「提出する」を押してください)`);
    }
  }

  if (loadError && !periods) {
    return (
      <Section title="希望シフトの提出">
        <Alert variant="error"><AlertDescription>読み込みに失敗しました: {loadError}</AlertDescription></Alert>
        <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={() => void load()}>もう一度読み込む</Button>
      </Section>
    );
  }
  if (!periods) return <Section title="希望シフトの提出"><p className="text-sm">読み込み中…</p></Section>;
  if (periods.length === 0) return <Section title="希望シフトの提出"><p className="text-sm text-muted-foreground">提出できるシフト期間がありません。店長が期間を作成するまでお待ちください。</p></Section>;

  const thisYear = today.slice(0, 4);
  const passed = !!period && !locked && nowMs > 0 && isDeadlinePassed(period.submitDeadline, nowMs);
  const counts = block ? splitEditCount(periodEdits, block) : { inside: 0, outside: 0 };
  const selEntry = period && selected ? effectiveEntry(saved, periodEdits, selected) : undefined;
  const hours = period?.preferenceHours ?? null;
  const fixedHours = hours?.mode === "fixed";
  const patterns = (period?.patterns ?? []).filter((pattern) => !preferenceHoursError(hours, pattern.startTime, pattern.endTime));
  const hoursError = selEntry && selEntry.kind !== "off" ? preferenceHoursError(hours, selEntry.startTime, selEntry.endTime) : null;
  const timeError = selEntry ? validateEntry(selEntry) ?? hoursError : null;

  return (
    <Section title="希望シフトの提出">
      <div className="flex flex-col gap-4" data-testid="pref-panel">
        <div>
          <label htmlFor="pref-period" className="text-sm font-semibold">勤務先・期間</label>
          <select id="pref-period" className={cn(selectCls, "mt-1 h-12 min-w-0 truncate text-base")} value={periodId} onChange={(e) => choosePeriod(e.target.value)}>
            {periods.map((p) => {
              const n = Object.keys(pruneEdits(savedMap(p.preferences), edits[p.id] ?? {})).length;
              return (
                <option key={p.id} value={p.id}>
                  {p.storeName} {rangeLabel(p.startDate, p.endDate, thisYear)}{n > 0 ? ` 編集中${n}日` : ""}
                </option>
              );
            })}
          </select>
          {period && (
            <div className="mt-2 min-w-0 text-sm" data-testid="pref-period-detail">
              <p>
                <span className="text-xs font-semibold text-primary" data-testid="pref-period-status">{locked ? "公開済み" : "受付中"}</span>
              </p>
            </div>
          )}
          {hours && <p className="mt-2 text-sm" data-testid="employee-preference-hours">
            {fixedHours ? "勤務希望の固定時刻" : "勤務希望を出せる時間"} <strong>{preferenceHoursLabel(hours)}</strong>
          </p>}
          {period?.submitDeadline && !locked && (
            <p className="mt-2 text-sm">
              提出締切: <span className="font-semibold">{fmtDeadline(period.submitDeadline)}</span>
              {passed && <span className="ml-2 rounded border border-warn-field-border bg-warn-field px-1.5 py-0.5 text-xs text-warn-text">締切を過ぎています</span>}
            </p>
          )}
          {passed && <p className="mt-1 text-xs text-muted-foreground">締切後も提出はできますが、店長へ連絡しておくと確実です。</p>}
        </div>

        {!locked && <p className="text-xs text-muted-foreground">提出した勤務希望は、店長のシフト表の下書きに反映されます。</p>}
        {locked && <Alert variant="warn"><AlertDescription>公開済みのため、希望の変更はできません。変更は店長へ連絡してください。</AlertDescription></Alert>}
        {pendingElsewhere > 0 && (
          <p role="status" className="rounded-md border border-warn-field-border bg-warn-field px-3 py-2 text-sm text-warn-text">
            他の期間にも未提出の編集があります。期間ごとに「提出する」を押してください。
          </p>
        )}

        {period && block && (
          <div className="min-w-0 border-y border-talmo-divider py-3">
            <div role="group" aria-label="表示の期間" className="mb-3 grid grid-cols-3 gap-1 rounded-lg bg-talmo-paper p-1" data-testid="pref-view-switch">
              {VIEW_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={mode === m}
                  data-testid={`pref-view-${m}`}
                  onClick={() => changeMode(m)}
                  className={cn(
                    "min-h-11 min-w-0 rounded-md px-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    mode === m ? "bg-primary font-bold text-primary-foreground" : "font-medium text-muted-foreground"
                  )}
                >
                  {VIEW_LABEL[m]}
                </button>
              ))}
            </div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <Button type="button" variant="ghost" className="h-11 min-w-11 px-2 text-primary" aria-label={`前の${VIEW_LABEL[mode]}へ`} disabled={block.start <= period.startDate} onClick={() => moveBlock(-1)}>
                <ChevronLeft className="size-5" aria-hidden="true" />
              </Button>
              <h3 className="min-w-0 text-center text-base font-bold" aria-live="polite" data-testid="pref-block-title">{blockTitle(mode, block)}</h3>
              <Button type="button" variant="ghost" className="h-11 min-w-11 px-2 text-primary" aria-label={`次の${VIEW_LABEL[mode]}へ`} disabled={block.end >= period.endDate} onClick={() => moveBlock(1)}>
                <ChevronRight className="size-5" aria-hidden="true" />
              </Button>
            </div>
            <div className="grid grid-cols-7 gap-px text-center text-xs font-semibold text-muted-foreground" aria-hidden="true">
              {weekHeader(mode).map((w) => <span key={w} className="py-1">{w}</span>)}
            </div>
            <div className="grid grid-cols-7 gap-px" role="group" aria-label={`${blockTitle(mode, block)}のカレンダー`}>
              {blockCells(mode, block).map((date, i) => {
                if (!date) return <span key={`b${i}`} aria-hidden="true" />;
                const inside = inPeriod(date, period.startDate, period.endDate);
                const st = dayStatus(saved, periodEdits, date);
                const e = effectiveEntry(saved, periodEdits, date);
                const isSel = selected === date;
                return (
                  <button
                    key={date}
                    type="button"
                    data-pref-date={date}
                    data-status={st}
                    disabled={!inside}
                    aria-pressed={isSel}
                    aria-label={inside ? `${longDay(date)}、${entryLabel(e)}、${STATUS_LABEL[st]}${isSel ? "、編集中の日" : ""}` : `${longDay(date)}、期間外`}
                    onClick={() => pick(date)}
                    className={cn(
                      "flex min-h-14 min-w-0 flex-col items-center justify-start gap-0.5 rounded-md px-0.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      !inside && "text-muted-foreground/50",
                      inside && st === "submitted" && "bg-talmo-leaf",
                      inside && st === "editing" && "bg-talmo-paper text-warn-text",
                      isSel && "font-bold ring-1 ring-inset ring-primary",
                      date === today && "font-bold underline"
                    )}
                  >
                    <span className="text-sm tabular-nums">{Number(date.slice(8, 10))}</span>
                    {inside && e && <span className="text-[10px] font-semibold leading-3" aria-hidden="true">{e.kind === "off" ? "休み" : e.kind === "standby" ? "応援" : "勤務"}</span>}
                    {inside && st !== "empty" && <span className="text-[9px] leading-3" aria-hidden="true">{st === "submitted" ? "提出済" : "編集中"}</span>}
                  </button>
                );
              })}
            </div>
            {!locked && !selected && <p className="mt-2 text-sm text-muted-foreground">日付をタップして、希望を入力してください。</p>}
          </div>
        )}

        {period && selected && inPeriod(selected, period.startDate, period.endDate) && (
          <section
            ref={editorRef}
            aria-label={`${longDay(selected)}の希望入力`}
            data-testid="pref-editor"
            className="flex flex-col gap-3 rounded-lg bg-talmo-paper p-3 sm:p-4"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-bold">{longDay(selected)}</h3>
                <p className="break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">{period.storeName}</p>
              </div>
              <span className="shrink-0 text-xs font-semibold text-primary" data-testid="pref-editor-status">{STATUS_LABEL[dayStatus(saved, periodEdits, selected)]}</span>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="pref-kind" className="text-sm font-medium">希望の種類</label>
              <select
                id="pref-kind"
                aria-label={`${dayLabel(selected)}の希望`}
                className={cn(selectCls, "h-12 text-base")}
                disabled={locked}
                value={selEntry?.kind ?? ""}
                onChange={(ev) => {
                  const v = ev.target.value;
                  if (v === "work" || v === "standby") {
                    const useStoreHours = hours && (fixedHours || !selEntry || preferenceHoursError(hours, selEntry.startTime, selEntry.endTime));
                    setEntry(selected, {
                      kind: v,
                      startTime: useStoreHours ? hours.open : selEntry?.startTime ?? DEFAULT_START,
                      endTime: useStoreHours ? hours.close : selEntry?.endTime ?? DEFAULT_END,
                    });
                  }
                  else if (v === "off") setEntry(selected, { kind: "off", startTime: selEntry?.startTime ?? DEFAULT_START, endTime: selEntry?.endTime ?? DEFAULT_END });
                  else setEntry(selected, null);
                }}
              >
                {!saved[selected] && <option value="">未入力</option>}
                <option value="work">勤務希望</option>
                <option value="standby">不足時のみ勤務可能</option>
                <option value="off">休み希望</option>
              </select>
            </div>

            {!locked && !fixedHours && patterns.length > 0 && (
              <div>
                <label htmlFor="pref-pattern" className="text-sm font-medium">勤務パターン</label>
                <select id="pref-pattern" className={cn(selectCls, "mt-1")} value="" onChange={(e) => {
                  const template = patterns.find((pattern) => pattern.name === e.target.value);
                  if (template) setEntry(selected, { kind: selEntry?.kind === "standby" ? "standby" : "work", startTime: template.startTime, endTime: template.endTime });
                }}>
                  <option value="">パターンから入力する</option>
                  {patterns.map((pattern) => <option key={pattern.name} value={pattern.name}>{pattern.name} {pattern.startTime}〜{pattern.endTime}</option>)}
                </select>
              </div>
            )}
            {selEntry && selEntry.kind !== "off" && (
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="pref-start" className="text-sm font-medium">開始時刻</label>
                  <Input id="pref-start" aria-label={`${dayLabel(selected)}の開始時刻`} type="time" className="h-12 min-w-0 text-base" disabled={locked} readOnly={fixedHours} value={selEntry.startTime} onChange={(ev) => setEntry(selected, { ...selEntry, startTime: ev.target.value })} />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="pref-end" className="text-sm font-medium">終了時刻</label>
                  <Input id="pref-end" aria-label={`${dayLabel(selected)}の終了時刻`} type="time" className="h-12 min-w-0 text-base" disabled={locked} readOnly={fixedHours} value={selEntry.endTime} onChange={(ev) => setEntry(selected, { ...selEntry, endTime: ev.target.value })} />
                </div>
                {timeError ? (
                  <p role="alert" className="col-span-2 text-sm text-error-text">{timeError}</p>
                ) : crossesMidnight(selEntry) ? (
                  <p className="col-span-2 text-sm text-muted-foreground" data-testid="pref-overnight">終了は翌日の {selEntry.endTime} として提出します。</p>
                ) : null}
              </div>
            )}
            {selEntry?.kind === "standby" && <p className="text-sm text-muted-foreground">人手が足りないときに、入力した時間内で勤務をお願いする場合があります。確定した勤務は公開後に表示します。</p>}
            {selEntry?.kind === "off" && <p className="text-sm text-muted-foreground">この日は休み希望として提出します。</p>}

            <div className="flex flex-wrap gap-2">
              {!locked && hours && hoursError && selEntry && selEntry.kind !== "off" && (
                <Button type="button" variant="outline" className="min-h-11" onClick={() => setEntry(selected, { kind: selEntry.kind, startTime: hours.open, endTime: hours.close })}>店舗の時刻を使う</Button>
              )}
              {!locked && periodEdits[selected] && (
                <Button type="button" variant="outline" className="min-h-11" onClick={() => setEntry(selected, null)}>この日の編集を元に戻す</Button>
              )}
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setSelected(null)}>閉じる</Button>
            </div>
          </section>
        )}

        {(changedCount > 0 || act.phase === "saving") && !locked ? (
          <div className="sticky bottom-[calc(var(--talmo-nav-height)+env(safe-area-inset-bottom))] z-10 border-t border-talmo-divider bg-card py-2 md:bottom-0" data-testid="pref-submit-bar">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-1 text-sm [overflow-wrap:anywhere]" data-testid="pref-summary">
              <span data-testid="pref-unsubmitted-total">
                未提出の編集 <strong className="tabular-nums">{changedCount}</strong>日分
                {counts.outside > 0 && <span className="text-xs text-muted-foreground">(この表示の外 {counts.outside}日を含む。まとめて提出します)</span>}
              </span>
              <span className="text-xs text-muted-foreground">提出済み {Object.keys(saved).length}日</span>
            </div>
            <Button className="h-12 w-full text-base" disabled={act.phase === "saving"} onClick={() => void submit()}>
              {act.phase === "saving" ? "提出中…" : "提出する"}
            </Button>
            {act.phase !== "unsaved" && <StatusLine phase={act.phase} message={act.message} />}
          </div>
        ) : (
          // 変更0件: 貼り付かない短い表示。提出ボタンは出さない。成功/エラーは直近の結果だけ残す
          <div data-testid="pref-summary">
            <p className="px-1 text-sm text-muted-foreground">提出済み <strong className="tabular-nums text-foreground">{Object.keys(saved).length}</strong>日</p>
            {act.phase !== "unsaved" && <StatusLine phase={act.phase} message={act.message} />}
          </div>
        )}
      </div>
    </Section>
  );
}

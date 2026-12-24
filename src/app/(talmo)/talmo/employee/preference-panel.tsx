"use client";

/**
 * 従業員の「希望提出」(スマホ向け): 月カレンダー → 日付をタップ → 勤務先と時刻を縦に入力 → 画面下部の「提出する」でまとめて提出。
 *  - 期間の選択も締切もない。いつの日付でも(過去・未来とも)、店長が何も作っていなくても提出できる。
 *    勤務先は所属が複数あるときだけ選ぶ。月をまたいで日付を編集しても、1回の「提出する」でまとめて提出できる。
 *  - 表示は 1か月/半月/1週間 を切り替え、前後の移動・月の直接指定・今日へ戻る、ができる。編集中の内容は、表示を動かしても勤務先ごとに残る。
 *  - 状態は文字で示す: 提出済み / 編集中 / 未入力(色だけに頼らない)。休み希望も同じ流れで入力できる。
 *  - 提出するのは、保存済みと違う日だけ(POST employee/preferences { storeId, items })。読み込みでは何も作らない。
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
  DEFAULT_END, DEFAULT_START, MAX_SUBMIT_DAYS, PREF_MAX_DATE, PREF_MIN_DATE, STATUS_LABEL, VIEW_LABEL, VIEW_MODES, adjacentAnchor, blockCells, blockOf, blockTitle,
  buildSubmit, canMoveBlock, clearSubmitted, crossesMidnight, dayStatus, effectiveEntry, entryLabel, mergeRanges, monthAnchor, pruneEdits, publishedOn, savedMap, splitEditCount,
  validateEntry, weekHeader, type PrefEntry, type SavedPref, type ViewMode,
} from "@/lib/talmo/preferenceDraft";
import { Section, StatusLine, api, dayLabel, selectCls, todayJst, useAction } from "../kit";

type StoreInfo = { id: string; name: string; preferenceHours: PreferenceHours | null; patterns: ShiftPattern[] };
type Coverage = { storeId: string; startDate: string; endDate: string; status: string };
type Calendar = { stores: StoreInfo[]; periods: Coverage[]; preferences: (SavedPref & { storeId: string })[] };
type Edits = Record<string, Record<string, PrefEntry>>; // 勤務先ID → 日付 → 入力(保存済みと違う分)
type SavedBy = Record<string, Record<string, SavedPref>>; // 勤務先ID → 日付 → 保存済み

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const longDay = (d: string) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日(${WEEK[new Date(`${d}T00:00:00Z`).getUTCDay()]})`;

export function PreferencePanel() {
  const today = todayJst();
  const [stores, setStores] = useState<StoreInfo[] | null>(null);
  const [coverage, setCoverage] = useState<Coverage[]>([]);
  const [savedBy, setSavedBy] = useState<SavedBy>({});
  const [loaded, setLoaded] = useState<{ from: string; to: string }[]>([]); // 読み込み済みの日付範囲(保存済みの有無を判断できる日)
  const [loadError, setLoadError] = useState<string | null>(null);
  const [storeId, setStoreId] = useState("");
  const [edits, setEdits] = useState<Edits>({});
  // 表示の切り替え(1か月/半月/1週間)。入力内容(edits)は表示と無関係に勤務先ごとに持つので、切り替え・移動をしても失われない
  const [mode, setMode] = useState<ViewMode>("month");
  const [anchor, setAnchor] = useState(today); // 表示ブロックに含まれる日
  const [selected, setSelected] = useState<string | null>(null);
  const act = useAction();
  const editorRef = useRef<HTMLElement | null>(null);
  const latestLoad = useRef(0);

  const block = useMemo(() => blockOf(mode, anchor), [mode, anchor]);
  const blockRef = useRef(block); // 送信中に画面を動かしても、提出後の読み直しは「今見ているブロック」に対して行う

  // 読み込みの成否を返す。範囲の保存済みの希望を差し替える(提出後の読み直しが失敗しても、提出済みの表示は維持する)。読み込みは何も作らない
  const load = useCallback(async (from: string, to: string): Promise<boolean> => {
    const ticket = ++latestLoad.current;
    const r = await api<Calendar>(`employee/preference-calendar?from=${from}&to=${to}`);
    if (ticket !== latestLoad.current) return r.ok; // 新しい読み込みが始まっている(古い結果で上書きしない)
    if (!r.ok) {
      setLoadError(r.error);
      return false;
    }
    setLoadError(null);
    setStores(r.data.stores);
    setStoreId((cur) => (r.data.stores.some((s) => s.id === cur) ? cur : r.data.stores[0]?.id ?? ""));
    setCoverage((cur) => [...cur.filter((c) => c.endDate < from || c.startDate > to), ...r.data.periods]);
    setSavedBy((cur) => {
      const next: SavedBy = {};
      for (const [sid, days] of Object.entries(cur)) next[sid] = Object.fromEntries(Object.entries(days).filter(([d]) => d < from || d > to));
      for (const p of r.data.preferences) (next[p.storeId] ??= {})[p.date] = { date: p.date, kind: p.kind, startTime: p.startTime, endTime: p.endTime };
      return next;
    });
    setLoaded((cur) => mergeRanges([...cur, { from, to }]));
    return true;
  }, []);
  useEffect(() => {
    blockRef.current = block;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(block.start, block.end);
  }, [load, block]);

  const isLoaded = (date: string) => loaded.some((r) => date >= r.from && date <= r.to);
  const store = stores?.find((s) => s.id === storeId);
  const saved = useMemo(() => savedMap(Object.values(savedBy[storeId] ?? {})), [savedBy, storeId]);
  const storeEdits = useMemo(() => pruneEdits(saved, edits[storeId] ?? {}), [saved, edits, storeId]);
  const changedCount = Object.keys(storeEdits).length;
  const pendingElsewhere = Object.entries(edits).filter(([id, e]) => id !== storeId && Object.keys(e).length > 0).length;

  // 未提出の編集があるまま閉じる・再読み込みする前に確認する
  const hasEdits = changedCount > 0 || pendingElsewhere > 0;
  useEffect(() => {
    if (!hasEdits) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasEdits]);

  function setEntry(date: string, next: PrefEntry | null) {
    if (!storeId) return;
    setEdits((cur) => {
      const mine = { ...(cur[storeId] ?? {}) };
      if (next) mine[date] = next;
      else delete mine[date];
      return { ...cur, [storeId]: mine };
    });
    act.markUnsaved();
  }

  function changeMode(next: ViewMode) {
    setMode(next);
    // 選んでいる日(なければ今見ているブロックの日)を含むブロックへ切り替える
    if (selected) setAnchor(selected);
  }

  function moveBlock(dir: -1 | 1) {
    setAnchor(adjacentAnchor(block, dir));
    setSelected(null);
  }

  function jumpToMonth(value: string) {
    const date = monthAnchor(value);
    if (!date) return;
    setAnchor(date);
    setSelected(null);
  }

  function chooseStore(id: string) {
    setStoreId(id);
    setSelected(null);
    act.setPhase("idle");
    act.setMessage("");
  }

  function pick(date: string) {
    setSelected((cur) => (cur === date ? null : date));
    // 開いた編集欄が画面外にならないよう、少し待って(描画後に)見える位置へ
    setTimeout(() => editorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 50);
  }

  async function submit() {
    if (!store) return;
    const { items, invalid } = buildSubmit(saved, storeEdits, PREF_MIN_DATE, PREF_MAX_DATE);
    if (invalid) {
      setSelected(invalid.date);
      setAnchor(invalid.date);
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
      const message = preferenceHoursError(store.preferenceHours, item.startTime, item.endTime);
      if (!message) continue;
      setSelected(item.date);
      setAnchor(item.date);
      act.setPhase("error");
      act.setMessage(`失敗: ${dayLabel(item.date)} ${message}`);
      return;
    }
    const sid = store.id;
    // 1回に提出できる日数を超える分は、日付順に区切って提出する(残りの編集はそのまま残る。もう一度「提出する」で続きを提出できる)
    const all = items;
    const sending = all.slice(0, MAX_SUBMIT_DAYS);
    const remaining = all.length - sending.length;
    const doneMessage = remaining > 0
      ? `${sending.length}日分を提出しました(保存済み)。残り${remaining}日分は未提出です。もう一度「提出する」を押してください`
      : `${sending.length}日分を提出しました(保存済み)`;
    const r = await act.run(
      () => api("employee/preferences", { method: "POST", body: { storeId: sid, items: sending } }),
      doneMessage
    );
    if (r.ok) {
      // 送った内容のままの編集だけを消す(送信中に変えた分・未送信の分は残す)。保存済みの最新はサーバーから読み直す
      setEdits((cur) => ({ ...cur, [sid]: clearSubmitted(cur[sid] ?? {}, sending) }));
      // 読み直しに失敗しても「提出済み」の表示が消えないよう、送った内容を保存済みとして先に反映する
      setSavedBy((cur) => {
        const days = { ...(cur[sid] ?? {}) };
        for (const it of sending) days[it.date] = { date: it.date, kind: it.kind, startTime: it.kind !== "off" ? it.startTime : null, endTime: it.kind !== "off" ? it.endTime : null };
        return { ...cur, [sid]: days };
      });
      // 送信中に表示を動かしていても、読み直すのは今見ているブロック(古いブロックの読み直しで、今の月の読み込みを捨てない)
      const now = blockRef.current;
      if (!(await load(now.start, now.end))) {
        act.setMessage(`${doneMessage}。最新の状態の読み込みには失敗しました。表示は提出した内容のままです`);
      }
    } else if (r.status === 400 || r.status === 409) {
      const now = blockRef.current;
      await load(now.start, now.end);
    } else if (r.status === 0) {
      act.setMessage(`失敗: ${r.error}(入力内容は残っています。通信が戻ったら、もう一度「提出する」を押してください)`);
    }
  }

  if (loadError && !stores) {
    return (
      <Section title="希望シフトの提出">
        <Alert variant="error"><AlertDescription>読み込みに失敗しました: {loadError}</AlertDescription></Alert>
        <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={() => void load(block.start, block.end)}>もう一度読み込む</Button>
      </Section>
    );
  }
  if (!stores) return <Section title="希望シフトの提出"><p className="text-sm">読み込み中…</p></Section>;
  if (stores.length === 0) return <Section title="希望シフトの提出"><p className="text-sm text-muted-foreground">所属している店舗がありません。店長へお問い合わせください。</p></Section>;

  const counts = splitEditCount(storeEdits, block);
  const selReady = !!selected && isLoaded(selected);
  const selEntry = selected && selReady ? effectiveEntry(saved, storeEdits, selected) : undefined;
  const hours = store?.preferenceHours ?? null;
  const fixedHours = hours?.mode === "fixed";
  const patterns = (store?.patterns ?? []).filter((pattern) => !preferenceHoursError(hours, pattern.startTime, pattern.endTime));
  const hoursError = selEntry && selEntry.kind !== "off" ? preferenceHoursError(hours, selEntry.startTime, selEntry.endTime) : null;
  const timeError = selEntry ? validateEntry(selEntry) ?? hoursError : null;
  const blockReady = isLoaded(block.start) && isLoaded(block.end);
  const selPublished = !!selected && !!store && publishedOn(coverage, store.id, selected);

  return (
    <Section title="希望シフトの提出">
      <div className="flex flex-col gap-4" data-testid="pref-panel">
        <div>
          {stores.length > 1 ? (
            <>
              <label htmlFor="pref-store" className="text-sm font-semibold">勤務先</label>
              <select id="pref-store" className={cn(selectCls, "mt-1 h-12 min-w-0 truncate text-base")} value={storeId} onChange={(e) => chooseStore(e.target.value)}>
                {stores.map((s) => {
                  const n = Object.keys(pruneEdits(savedMap(Object.values(savedBy[s.id] ?? {})), edits[s.id] ?? {})).length;
                  return <option key={s.id} value={s.id}>{s.name}{n > 0 ? ` 編集中${n}日` : ""}</option>;
                })}
              </select>
            </>
          ) : (
            <p className="text-sm"><span className="font-semibold">勤務先</span> <span data-testid="pref-store-name">{store?.name}</span></p>
          )}
          {hours && <p className="mt-2 text-sm" data-testid="employee-preference-hours">
            {fixedHours ? "勤務希望の固定時刻" : "勤務希望を出せる時間"} <strong>{preferenceHoursLabel(hours)}</strong>
          </p>}
        </div>

        <p className="text-xs text-muted-foreground">日付を選んで、いつの日でも希望を提出できます。提出した勤務希望は、店長のシフト表の下書きに反映されます。</p>
        {pendingElsewhere > 0 && (
          <p role="status" className="rounded-md border border-warn-field-border bg-warn-field px-3 py-2 text-sm text-warn-text">
            他の勤務先にも未提出の編集があります。勤務先ごとに「提出する」を押してください。
          </p>
        )}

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
            <Button type="button" variant="ghost" className="h-11 min-w-11 px-2 text-primary" aria-label={`前の${VIEW_LABEL[mode]}へ`} disabled={!canMoveBlock(block, -1)} onClick={() => moveBlock(-1)}>
              <ChevronLeft className="size-5" aria-hidden="true" />
            </Button>
            <h3 className="min-w-0 text-center text-base font-bold" aria-live="polite" data-testid="pref-block-title">{blockTitle(mode, block)}</h3>
            <Button type="button" variant="ghost" className="h-11 min-w-11 px-2 text-primary" aria-label={`次の${VIEW_LABEL[mode]}へ`} disabled={!canMoveBlock(block, 1)} onClick={() => moveBlock(1)}>
              <ChevronRight className="size-5" aria-hidden="true" />
            </Button>
          </div>
          <div className="mb-2 flex flex-wrap items-center justify-center gap-2">
            <label htmlFor="pref-month" className="sr-only">表示する月</label>
            <Input id="pref-month" type="month" min={PREF_MIN_DATE.slice(0, 7)} max={PREF_MAX_DATE.slice(0, 7)} className="h-11 w-44 min-w-0 text-base" value={anchor.slice(0, 7)} onChange={(e) => jumpToMonth(e.target.value)} />
            <Button type="button" variant="outline" className="min-h-11" disabled={block.start <= today && today <= block.end} onClick={() => { setAnchor(today); setSelected(null); }}>今日へ</Button>
          </div>
          {loadError && (
            <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-sm text-error-text">
              <span>この表示の提出済みの内容を読み込めませんでした: {loadError}</span>
              <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => void load(block.start, block.end)}>もう一度読み込む</Button>
            </div>
          )}
          {!loadError && !blockReady && <p role="status" className="mb-2 text-center text-xs text-muted-foreground">読み込み中…</p>}
          <div className="grid grid-cols-7 gap-px text-center text-xs font-semibold text-muted-foreground" aria-hidden="true">
            {weekHeader(mode).map((w) => <span key={w} className="py-1">{w}</span>)}
          </div>
          <div className="grid grid-cols-7 gap-px" role="group" aria-label={`${blockTitle(mode, block)}のカレンダー`}>
            {blockCells(mode, block).map((date, i) => {
              if (!date) return <span key={`b${i}`} aria-hidden="true" />;
              const st = dayStatus(saved, storeEdits, date);
              const e = effectiveEntry(saved, storeEdits, date);
              const isSel = selected === date;
              return (
                <button
                  key={date}
                  type="button"
                  data-pref-date={date}
                  data-status={st}
                  aria-pressed={isSel}
                  aria-label={`${longDay(date)}、${entryLabel(e)}、${STATUS_LABEL[st]}${isSel ? "、編集中の日" : ""}`}
                  onClick={() => pick(date)}
                  className={cn(
                    "flex min-h-14 min-w-0 flex-col items-center justify-start gap-0.5 rounded-md px-0.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    st === "submitted" && "bg-talmo-leaf",
                    st === "editing" && "bg-talmo-paper text-warn-text",
                    isSel && "font-bold ring-1 ring-inset ring-primary",
                    date === today && "font-bold underline"
                  )}
                >
                  <span className="text-sm tabular-nums">{Number(date.slice(8, 10))}</span>
                  {e && <span className="text-[10px] font-semibold leading-3" aria-hidden="true">{e.kind === "off" ? "休み" : e.kind === "standby" ? "応援" : "勤務"}</span>}
                  {st !== "empty" && <span className="text-[9px] leading-3" aria-hidden="true">{st === "submitted" ? "提出済" : "編集中"}</span>}
                </button>
              );
            })}
          </div>
          {!selected && <p className="mt-2 text-sm text-muted-foreground">日付をタップして、希望を入力してください。</p>}
        </div>

        {store && selected && (
          <section
            ref={editorRef}
            aria-label={`${longDay(selected)}の希望入力`}
            data-testid="pref-editor"
            className="flex flex-col gap-3 rounded-lg bg-talmo-paper p-3 sm:p-4"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-bold">{longDay(selected)}</h3>
                <p className="break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">{store.name}</p>
              </div>
              {selReady && <span className="shrink-0 text-xs font-semibold text-primary" data-testid="pref-editor-status">{STATUS_LABEL[dayStatus(saved, storeEdits, selected)]}</span>}
            </div>
            {selPublished && <Alert variant="warn"><AlertDescription>この日は公開済みのシフトがあります。希望を提出しても公開中のシフトは変更されません。提出した希望は店長が確認して、必要なときに反映します。</AlertDescription></Alert>}

            {!selReady ? (
              loadError
                ? <p role="alert" className="text-sm text-error-text">この日の提出済みの内容を読み込めていません。上の「もう一度読み込む」を押してください。</p>
                : <p role="status" className="text-sm text-muted-foreground">この日の提出済みの内容を読み込み中…</p>
            ) : (
              <>
                <div className="flex flex-col gap-1">
                  <label htmlFor="pref-kind" className="text-sm font-medium">希望の種類</label>
                  <select
                    id="pref-kind"
                    aria-label={`${dayLabel(selected)}の希望`}
                    className={cn(selectCls, "h-12 text-base")}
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

                {!fixedHours && patterns.length > 0 && (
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
                      <Input id="pref-start" aria-label={`${dayLabel(selected)}の開始時刻`} type="time" className="h-12 min-w-0 text-base" readOnly={fixedHours} value={selEntry.startTime} onChange={(ev) => setEntry(selected, { ...selEntry, startTime: ev.target.value })} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label htmlFor="pref-end" className="text-sm font-medium">終了時刻</label>
                      <Input id="pref-end" aria-label={`${dayLabel(selected)}の終了時刻`} type="time" className="h-12 min-w-0 text-base" readOnly={fixedHours} value={selEntry.endTime} onChange={(ev) => setEntry(selected, { ...selEntry, endTime: ev.target.value })} />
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
              </>
            )}

            <div className="flex flex-wrap gap-2">
              {selReady && hours && hoursError && selEntry && selEntry.kind !== "off" && (
                <Button type="button" variant="outline" className="min-h-11" onClick={() => setEntry(selected, { kind: selEntry.kind, startTime: hours.open, endTime: hours.close })}>店舗の時刻を使う</Button>
              )}
              {storeEdits[selected] && (
                <Button type="button" variant="outline" className="min-h-11" onClick={() => setEntry(selected, null)}>この日の編集を元に戻す</Button>
              )}
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setSelected(null)}>閉じる</Button>
            </div>
          </section>
        )}

        {changedCount > 0 || act.phase === "saving" ? (
          <div className="sticky bottom-[calc(var(--talmo-nav-height)+env(safe-area-inset-bottom))] z-10 border-t border-talmo-divider bg-card py-2 md:bottom-0" data-testid="pref-submit-bar">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-1 text-sm [overflow-wrap:anywhere]" data-testid="pref-summary">
              <span data-testid="pref-unsubmitted-total">
                未提出の編集 <strong className="tabular-nums">{changedCount}</strong>日分
                {changedCount > MAX_SUBMIT_DAYS && <span className="text-xs text-muted-foreground" data-testid="pref-batch-note">(一度に{MAX_SUBMIT_DAYS}日分まで。日付順に提出し、残り{changedCount - MAX_SUBMIT_DAYS}日分は編集のまま残ります)</span>}
                {counts.outside > 0 && <span className="text-xs text-muted-foreground">(この表示の外 {counts.outside}日を含む。まとめて提出します)</span>}
              </span>
              <span className="text-xs text-muted-foreground">この表示の提出済み {Object.keys(saved).filter((d) => d >= block.start && d <= block.end).length}日</span>
            </div>
            <Button className="h-12 w-full text-base" disabled={act.phase === "saving"} onClick={() => void submit()}>
              {act.phase === "saving" ? "提出中…" : "提出する"}
            </Button>
            {act.phase !== "unsaved" && <StatusLine phase={act.phase} message={act.message} />}
          </div>
        ) : (
          // 変更0件: 貼り付かない短い表示。提出ボタンは出さない。成功/エラーは直近の結果だけ残す
          <div data-testid="pref-summary">
            <p className="px-1 text-sm text-muted-foreground">この表示の提出済み <strong className="tabular-nums text-foreground">{Object.keys(saved).filter((d) => d >= block.start && d <= block.end).length}</strong>日</p>
            {act.phase !== "unsaved" && <StatusLine phase={act.phase} message={act.message} />}
          </div>
        )}
      </div>
    </Section>
  );
}

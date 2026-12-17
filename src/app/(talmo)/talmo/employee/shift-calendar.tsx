"use client";

/**
 * 従業員の「シフト」画面: 月カレンダー。公開済みのシフトだけを、店舗ごとの公開範囲の設定に従って表示する。
 *   own_only: 自分の勤務のみ / counts_only: 出勤人数+自分の勤務 / team_names: 出勤者の名前と時間(自分も分かる)
 * 他人の情報は、サーバー(employee/team-shifts)が設定に応じて返したものだけを表示する(画面側で隠しているのではない)。
 */
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { SHIFT_VISIBILITY_LABELS, dayHeadcount, type ShiftVisibility } from "@/lib/talmo/shiftVisibility";
import { Section, StateBadge, api, hhmm, selectCls, todayJst } from "../kit";

type StoreInfo = { id: string; name: string; visibility: ShiftVisibility };
type Mine = { id: string; date: string; startAt: string; endAt: string; storeId: string; storeName: string; version: number };
type Count = { storeId: string; date: string; count: number };
type Team = { date: string; startAt: string; endAt: string; storeId: string; storeName: string; version: number; name: string };
type TeamShifts = { from: string; to: string; stores: StoreInfo[]; mine: Mine[]; counts: Count[]; team: Team[] };
type Loaded = { month: string; res: { ok: true; data: TeamShifts } | { ok: false; error: string } };

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const pad = (n: number) => String(n).padStart(2, "0");
const lastDayOf = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const shiftMonth = (month: string, delta: number) => {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
};
const monthLabel = (month: string) => `${month.slice(0, 4)}年${Number(month.slice(5, 7))}月`;
const longDay = (date: string) => `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日(${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]})`;

export function ShiftCalendar() {
  const today = todayJst();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [selected, setSelected] = useState<string | null>(today);
  const [storeId, setStoreId] = useState("");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    void api<TeamShifts>(`employee/team-shifts?from=${month}-01&to=${month}-${pad(lastDayOf(month))}`).then((r) => {
      if (alive) setLoaded({ month, res: r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error } });
    });
    return () => {
      alive = false;
    };
  }, [month, retry]);

  const loading = !loaded || loaded.month !== month;
  const data = !loading && loaded.res.ok ? loaded.res.data : null;
  const error = !loading && !loaded.res.ok ? loaded.res.error : null;

  const view = useMemo(() => {
    if (!data) return null;
    const inStore = (id: string) => !storeId || id === storeId;
    const mine = data.mine.filter((m) => inStore(m.storeId));
    const counts = data.counts.filter((c) => inStore(c.storeId));
    const team = data.team.filter((t) => inStore(t.storeId));
    const stores = data.stores.filter((s) => inStore(s.id));
    return { mine, counts, team, stores };
  }, [data, storeId]);

  const go = (delta: number) => {
    const next = shiftMonth(month, delta);
    setMonth(next);
    setSelected(next === today.slice(0, 7) ? today : `${next}-01`);
  };

  const days = Array.from({ length: lastDayOf(month) }, (_, i) => `${month}-${pad(i + 1)}`);
  const offset = new Date(`${month}-01T00:00:00Z`).getUTCDay();

  return (
    <Section title="シフト(公開済み)">
      <p className="mb-3 text-sm text-muted-foreground">
        公開済みのシフトだけを表示します。他の人の表示は、店舗ごとの現在の設定によります。自分のシフトは常に表示されます。
      </p>

      {data && data.stores.length > 1 && (
        <div className="mb-3 max-w-xs">
          <label htmlFor="cal-store" className="text-sm font-medium">店舗で絞り込み</label>
          <select id="cal-store" className={selectCls} value={storeId} onChange={(e) => setStoreId(e.target.value)}>
            <option value="">すべての店舗</option>
            {data.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
      )}

      <div className="mb-2 flex items-center justify-between gap-2">
        <Button type="button" variant="outline" className="h-11 min-w-20" onClick={() => go(-1)} aria-label="前の月へ">‹ 前月</Button>
        <h3 className="text-base font-bold" aria-live="polite">{monthLabel(month)}</h3>
        <Button type="button" variant="outline" className="h-11 min-w-20" onClick={() => go(1)} aria-label="次の月へ">次月 ›</Button>
      </div>

      {loading && <p role="status" className="py-6 text-center text-sm">読み込み中…</p>}
      {error && (
        <div role="alert" className="rounded-md border border-error-field-border bg-error-field px-3 py-2 text-sm text-error-text">
          <p>読み込みに失敗しました: {error}</p>
          <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => { setLoaded(null); setRetry((n) => n + 1); }}>もう一度読み込む</Button>
        </div>
      )}

      {view && data && (
        <>
          <div className="grid grid-cols-7 gap-px text-center text-xs font-semibold text-muted-foreground" aria-hidden="true">
            {WEEK.map((w) => <span key={w} className="py-1">{w}</span>)}
          </div>
          <div className="grid grid-cols-7 gap-1" role="group" aria-label={`${monthLabel(month)}のカレンダー`}>
            {Array.from({ length: offset }, (_, i) => <span key={`b${i}`} aria-hidden="true" />)}
            {days.map((date) => {
              const mineN = view.mine.filter((m) => m.date === date).length;
              const total = dayHeadcount(date, view.stores, view, storeId || undefined);
              const isSel = selected === date;
              const label = `${longDay(date)}${mineN > 0 ? "、自分の勤務あり" : ""}${total > 0 ? `、出勤${total}人` : ""}${isSel ? "、選択中" : ""}`;
              return (
                <button
                  key={date}
                  type="button"
                  aria-label={label}
                  aria-pressed={isSel}
                  onClick={() => setSelected(date)}
                  className={`flex min-h-14 min-w-0 flex-col items-center gap-0.5 rounded-md border px-0.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${isSel ? "border-primary bg-primary/10 font-bold" : "border-border"} ${date === today ? "underline" : ""}`}
                >
                  <span className="tabular-nums">{Number(date.slice(8, 10))}</span>
                  {mineN > 0 && <span className="rounded bg-primary px-1 text-[10px] leading-4 text-primary-foreground" aria-hidden="true">自分</span>}
                  {total > 0 && <span className="text-[10px] leading-4 tabular-nums" aria-hidden="true">{total}人</span>}
                </button>
              );
            })}
          </div>

          <ul className="mt-3 flex flex-col gap-1 text-xs text-muted-foreground" aria-label="店舗ごとの表示範囲">
            {view.stores.map((s) => (
              <li key={s.id}><span className="font-semibold text-foreground">{s.name}</span>: {SHIFT_VISIBILITY_LABELS[s.visibility].label}</li>
            ))}
          </ul>

          {selected && selected.startsWith(month) && <DayDetail date={selected} view={view} />}
          {view.stores.length === 0 && view.mine.length === 0 && (
            <p className="mt-3 text-sm text-muted-foreground">所属している店舗がありません。店長または給与担当へご確認ください。</p>
          )}
        </>
      )}
    </Section>
  );
}

function DayDetail({ date, view }: { date: string; view: { mine: Mine[]; counts: Count[]; team: Team[]; stores: StoreInfo[] } }) {
  const mine = view.mine.filter((m) => m.date === date);
  const sections = view.stores.map((s) => {
    const myHere = mine.filter((m) => m.storeId === s.id);
    const team = view.team.filter((t) => t.date === date && t.storeId === s.id);
    const count = view.counts.find((c) => c.date === date && c.storeId === s.id)?.count ?? 0;
    return { s, myHere, team, count };
  });
  const nothing = mine.length === 0 && sections.every((x) => x.team.length === 0 && x.count === 0);
  return (
    <section className="mt-4 rounded-md border border-border p-3" aria-label={`${longDay(date)}の詳細`} data-testid="day-detail">
      <h3 className="mb-2 text-sm font-bold">{longDay(date)}</h3>
      {nothing && <p className="text-sm text-muted-foreground">この日に表示できる公開済みシフトはありません</p>}
      <div className="flex flex-col gap-3">
        {sections.map((x) => ({ key: x.s.id, name: x.s.name, v: x.s.visibility, myHere: x.myHere, team: x.team, count: x.count })).map((x) => {
          if (x.myHere.length === 0 && x.team.length === 0 && x.count === 0) return null;
          const rows = [
            ...x.myHere.map((m) => ({ k: m.id, name: "自分", me: true, startAt: m.startAt, endAt: m.endAt, version: m.version })),
            ...x.team.map((t, i) => ({ k: `${t.name}-${i}`, name: t.name, me: false, startAt: t.startAt, endAt: t.endAt, version: t.version })),
          ].sort((a, b) => a.startAt.localeCompare(b.startAt));
          return (
            <div key={x.key}>
              <p className="text-sm font-semibold">{x.name}</p>
              {x.v === "counts_only" && x.count > 0 && <p className="text-sm">出勤 <span className="font-bold tabular-nums">{x.count}</span> 人(名前・勤務時間は表示されません)</p>}
              <ul className="mt-1 divide-y divide-border rounded-md border border-border text-sm">
                {rows.map((r) => (
                  <li key={r.k} className="flex flex-wrap items-center justify-between gap-1 px-2 py-1.5">
                    <span className="min-w-0 break-words">{r.me ? <StateBadge kind="ok">自分</StateBadge> : r.name}</span>
                    <span className="tabular-nums">{hhmm(r.startAt)} 〜 {hhmm(r.endAt)}</span>
                    <span className="text-xs text-muted-foreground">第{r.version}版</span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}

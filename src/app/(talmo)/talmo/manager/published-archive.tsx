"use client";

/**
 * 店長の「公開シフト」: 担当店舗の公開済みシフトを月ごとに見る(閲覧専用)。シフト期間の選択は不要で、過去の月にも制限なく移動できる。
 * 1回に取得するのは表示中の1か月だけ。退職した従業員の勤務も、記録が残っていれば表示する。
 */
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Section, api, hhmm, jstDay, todayJst } from "../kit";
import { DayCell, MonthGrid, MonthNav, longDay, monthRange } from "../month-calendar";

type PublishedShift = { employeeId: string; name: string; date: string; startAt: string; endAt: string };
type Month = { from: string; to: string; storeId: string; storeName: string; shifts: PublishedShift[] };
type Loaded = { key: string; res: { ok: true; data: Month } | { ok: false; error: string } };

export function PublishedArchive({ storeId }: { storeId: string }) {
  const today = todayJst();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [selected, setSelected] = useState<string>(today);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [retry, setRetry] = useState(0);
  const key = `${storeId}|${month}`;

  useEffect(() => {
    let alive = true;
    const { from, to } = monthRange(month);
    void api<Month>(`manager/published-shifts?storeId=${encodeURIComponent(storeId)}&from=${from}&to=${to}`).then((r) => {
      if (alive) setLoaded({ key, res: r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error } });
    });
    return () => {
      alive = false;
    };
  }, [storeId, month, key, retry]);

  const loading = !loaded || loaded.key !== key;
  const data = !loading && loaded.res.ok ? loaded.res.data : null;
  const error = !loading && !loaded.res.ok ? loaded.res.error : null;

  const byDate = useMemo(() => {
    const map = new Map<string, PublishedShift[]>();
    for (const s of data?.shifts ?? []) {
      const day = map.get(s.date) ?? [];
      day.push(s);
      map.set(s.date, day);
    }
    return map;
  }, [data]);

  const goMonth = (next: string) => {
    setMonth(next);
    setSelected(next === today.slice(0, 7) ? today : `${next}-01`);
  };

  const thisMonth = today.slice(0, 7);
  const extra = month !== thisMonth && <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => goMonth(thisMonth)}>今月へ</Button>;

  return (
    <Section title="公開シフト">
      <p className="mb-2 text-xs text-muted-foreground">公開済みのシフトを月ごとに確認できます(閲覧のみ)。過去の月も、期間を選ばずに表示できます。</p>
      <MonthNav month={month} onMonth={goMonth} extra={extra} />

      {loading && <p role="status" className="py-6 text-center text-sm">読み込み中…</p>}
      {error && (
        <div role="alert" className="rounded-md border border-error-field-border bg-error-field px-3 py-2 text-sm text-error-text">
          <p>読み込みに失敗しました: {error}</p>
          <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => { setLoaded(null); setRetry((n) => n + 1); }}>もう一度読み込む</Button>
        </div>
      )}

      {data && (
        <>
          <MonthGrid month={month} renderDay={(date) => {
            const rows = byDate.get(date) ?? [];
            const people = new Set(rows.map((r) => r.employeeId)).size;
            const isSel = selected === date;
            return (
              <DayCell key={date} date={date} today={today} selected={isSel} tint={people > 0} onSelect={() => setSelected(date)}
                label={`${longDay(date)}${people > 0 ? `、出勤${people}人` : "、公開済みの勤務なし"}${isSel ? "、選択中" : ""}`}
                badges={people > 0 ? <span className="tabular-nums">{people}人</span> : undefined} />
            );
          }} />
          {selected.startsWith(month) && <ArchiveDay date={selected} storeName={data.storeName} rows={byDate.get(selected) ?? []} />}
          {data.shifts.length === 0 && <p className="mt-3 text-sm text-muted-foreground" data-testid="archive-empty">この月に公開済みのシフトはありません</p>}
        </>
      )}
    </Section>
  );
}

function ArchiveDay({ date, storeName, rows }: { date: string; storeName: string; rows: PublishedShift[] }) {
  return (
    <section className="mt-4 rounded-lg bg-talmo-paper p-3 sm:p-4" aria-label={`${longDay(date)}の詳細`} data-testid="archive-day">
      <h3 className="mb-2 font-bold">{longDay(date)}の公開シフト<span className="ml-2 text-sm font-normal text-muted-foreground">{storeName}</span></h3>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">この日の公開済みシフトはありません</p> : (
        <ul className="divide-y divide-talmo-divider text-sm">
          {rows.map((r, i) => (
            <li key={`${r.employeeId}-${r.startAt}-${i}`} className="flex min-h-9 flex-wrap items-center justify-between gap-2 py-1.5">
              <span className="min-w-0 break-words">{r.name}</span>
              <span className="tabular-nums">{hhmm(r.startAt)} 〜 {jstDay(r.endAt) > jstDay(r.startAt) && "翌"}{hhmm(r.endAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

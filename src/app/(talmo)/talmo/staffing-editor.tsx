"use client";

/**
 * 曜日・時間帯別の必要人数の設定画面(店長=担当店舗、給与担当=同一法人の全店舗)。
 * 1設定 = 曜日 / 開始時刻 / 終了時刻 / 必要人数。終了が開始以前なら翌日まで(日またぎ)。人数0は「設定なし」(保存時に削除)。
 * 重複は保存前にここで理由を表示し、サーバーとDBでも同じ検査をする。法人はログイン情報から決まり、画面は法人IDを送らない。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StaffingValidationError, WEEKDAY_LABELS, isOvernight, normalizeSlots, type StaffingSlot } from "@/lib/talmo/staffing";
import { Field, Section, StatusLine, api, selectCls, useAction } from "./kit";

type StoreOption = { id: string; name: string; slotCount: number; legacyRequiredHeadcount: number };
type Loaded = { store: { id: string; name: string }; legacyRequiredHeadcount: number; slots: StaffingSlot[] };
type Row = { uid: number; weekday: number; startTime: string; endTime: string; headcount: string };

/** 月曜始まりで並べる(weekday は 0=日 … 6=土) */
const DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function StaffingEditor({ onSaved }: { onSaved?: () => void | Promise<void> }) {
  const [stores, setStores] = useState<StoreOption[] | null>(null);
  const [storeId, setStoreId] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [legacy, setLegacy] = useState(0);
  const uid = useRef(0);
  const act = useAction();

  const toRows = useCallback((slots: StaffingSlot[]): Row[] => slots.map((s) => ({ uid: ++uid.current, ...s, headcount: String(s.headcount) })), []);

  useEffect(() => {
    let alive = true;
    void api<StoreOption[]>("staffing/stores").then((r) => {
      if (!alive || !r.ok) return;
      setStores(r.data);
      setStoreId((cur) => cur || r.data[0]?.id || "");
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!storeId) return;
    let alive = true;
    void api<Loaded>(`staffing/requirements?storeId=${encodeURIComponent(storeId)}`).then((r) => {
      if (!alive || !r.ok) return;
      setRows(toRows(r.data.slots));
      setLegacy(r.data.legacyRequiredHeadcount);
    });
    return () => {
      alive = false;
    };
  }, [storeId, toRows]);

  // 保存前の検査(サーバーと同じ関数)。理由を画面に出し、直るまで保存させない
  const problem = useMemo(() => {
    if (!rows) return null;
    try {
      normalizeSlots(rows.map((r) => ({ weekday: r.weekday, startTime: r.startTime, endTime: r.endTime, headcount: r.headcount === "" ? NaN : Number(r.headcount) })));
      return null;
    } catch (e) {
      return e instanceof StaffingValidationError ? e.message : "入力内容を確認してください";
    }
  }, [rows]);

  if (!stores) return <p className="text-sm">読み込み中…</p>;
  if (stores.length === 0) return <p className="text-sm text-muted-foreground">設定できる店舗がありません</p>;

  const change = (id: number, patch: Partial<Row>) => {
    setRows((cur) => (cur ?? []).map((r) => (r.uid === id ? { ...r, ...patch } : r)));
    act.markUnsaved();
  };
  const add = (weekday: number) => {
    const last = (rows ?? []).filter((r) => r.weekday === weekday).at(-1);
    setRows((cur) => [...(cur ?? []), { uid: ++uid.current, weekday, startTime: last?.endTime && last.endTime > last.startTime ? last.endTime : "09:00", endTime: "18:00", headcount: "1" }]);
    act.markUnsaved();
  };
  const remove = (id: number) => {
    setRows((cur) => (cur ?? []).filter((r) => r.uid !== id));
    act.markUnsaved();
  };

  async function save() {
    if (!rows || problem) return;
    const slots = rows.map((r) => ({ weekday: r.weekday, startTime: r.startTime, endTime: r.endTime, headcount: Number(r.headcount) }));
    const r = await act.run(() => api<{ saved: number; slots: StaffingSlot[] }>("staffing/requirements", { method: "POST", body: { storeId, slots } }), "必要人数を保存しました");
    if (r.ok) {
      setRows(toRows(r.data.slots));
      setStores((cur) => cur?.map((s) => (s.id === storeId ? { ...s, slotCount: r.data.saved } : s)) ?? cur);
      await onSaved?.();
    }
  }

  const saving = act.phase === "saving";
  return (
    <div className="flex flex-col gap-6">
      <Section title="店舗の必要人数(曜日・時間帯別)">
        <Field label="店舗" htmlFor="stf-store" className="max-w-sm">
          <select id="stf-store" className={selectCls} value={storeId} onChange={(e) => { setStoreId(e.target.value); setRows(null); act.setPhase("idle"); }}>
            {stores.map((s) => <option key={s.id} value={s.id}>{s.name}({s.slotCount > 0 ? `設定${s.slotCount}件` : "未設定"})</option>)}
          </select>
        </Field>
        <p className="mt-3 text-sm text-muted-foreground">
          曜日ごとに、時間帯と必要人数を設定します。終了時刻が開始時刻と同じか早いときは翌日までの時間帯(日またぎ)です。人数を0にした行は保存時に削除されます。
          日付ごとの臨時の変更はできません(曜日の設定が基本です)。
        </p>
        {rows && legacy > 0 && rows.length === 0 && (
          <p className="mt-2 text-sm text-warn-text">
            この店舗は、従来の「1日あたり{legacy}人」の設定で不足を判定しています。曜日・時間帯を保存すると、そちらが優先されます。
          </p>
        )}
      </Section>

      {rows && (
        <Section title="曜日・時間帯ごとの人数">
          <div className="flex flex-col gap-6">
            {DISPLAY_ORDER.map((weekday) => {
              const mine = rows.filter((r) => r.weekday === weekday);
              return (
                <div key={weekday} className="border-b border-border pb-4" data-testid={`stf-day-${weekday}`}>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-bold">{WEEKDAY_LABELS[weekday]}曜日</h3>
                    <Button type="button" size="sm" variant="outline" onClick={() => add(weekday)} aria-label={`${WEEKDAY_LABELS[weekday]}曜日に時間帯を追加`}>時間帯を追加</Button>
                  </div>
                  {mine.length === 0 ? (
                    <p className="mt-2 text-sm text-muted-foreground">設定なし(必要人数を設けない)</p>
                  ) : (
                    <ul className="mt-2 flex flex-col gap-3">
                      {mine.map((r) => {
                        const n = `${WEEKDAY_LABELS[weekday]}曜日 ${r.startTime}〜${r.endTime}`;
                        return (
                          <li key={r.uid} className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[1fr_1fr_6rem_auto]">
                            <Field label="開始" htmlFor={`stf-s-${r.uid}`}><Input id={`stf-s-${r.uid}`} type="time" value={r.startTime} onChange={(e) => change(r.uid, { startTime: e.target.value })} /></Field>
                            <Field label="終了" htmlFor={`stf-e-${r.uid}`}><Input id={`stf-e-${r.uid}`} type="time" value={r.endTime} onChange={(e) => change(r.uid, { endTime: e.target.value })} /></Field>
                            <Field label="必要人数" htmlFor={`stf-h-${r.uid}`}><Input id={`stf-h-${r.uid}`} type="number" inputMode="numeric" min={0} max={99} step={1} value={r.headcount} onChange={(e) => change(r.uid, { headcount: e.target.value })} /></Field>
                            <Button type="button" size="sm" variant="ghost" aria-label={`${n}の設定を削除`} onClick={() => remove(r.uid)}>削除</Button>
                            <p className="col-span-2 text-xs text-muted-foreground sm:col-span-4">
                              {r.startTime && r.endTime && isOvernight(r.startTime, r.endTime) && <span className="text-warn-text">日またぎ(翌日{r.endTime}まで) </span>}
                              {r.headcount === "0" && <span>人数0のため保存時に削除されます</span>}
                            </p>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>

          {problem && <p role="alert" className="mt-3 border-l-4 border-error-field-border pl-3 text-sm text-error-text" data-testid="stf-problem">✕ 保存できません: {problem}</p>}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button type="button" onClick={save} disabled={saving || !!problem}>必要人数を保存</Button>
          </div>
          <StatusLine phase={act.phase} message={act.message} />
        </Section>
      )}
    </div>
  );
}

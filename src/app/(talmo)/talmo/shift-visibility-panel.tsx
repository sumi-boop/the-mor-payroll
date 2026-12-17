"use client";

/**
 * 従業員向けシフト公開範囲の設定画面(店長=担当店舗、給与担当=自法人の全店舗)。
 * 法人はログイン情報から決まり、画面は法人IDを送らない。変更は監査ログに残る。
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SHIFT_VISIBILITIES, SHIFT_VISIBILITY_LABELS, type ShiftVisibility } from "@/lib/talmo/shiftVisibility";
import { Section, StatusLine, api, useAction } from "./kit";

type StoreRow = { id: string; name: string; visibility: ShiftVisibility };

export function ShiftVisibilityPanel() {
  const [stores, setStores] = useState<StoreRow[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    void api<StoreRow[]>("shift-visibility/stores").then((r) => {
      if (!alive) return;
      if (r.ok) setStores(r.data);
      else setError(r.error);
    });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <Section title="従業員への公開範囲(シフトカレンダー)">
      <p className="text-sm text-muted-foreground">
        従業員のスマホのシフト画面で、他の人の出勤をどこまで見せるかを店舗ごとに決めます。<strong className="text-foreground">公開済みのシフトだけ</strong>が対象で、
        作成中のシフトは表示されません。<strong className="text-foreground">自分のシフトは、どの設定でも本人には常に見えます。</strong>
        給与・連絡先などの個人情報は、どの設定でも表示されません。変更は記録に残ります。
      </p>
      {error && <p role="alert" className="mt-3 text-sm text-error-text">読み込みに失敗しました: {error}</p>}
      {!stores && !error && <p className="mt-3 text-sm">読み込み中…</p>}
      {stores && stores.length === 0 && <p className="mt-3 text-sm text-muted-foreground">設定できる店舗がありません</p>}
      <div className="mt-3 flex flex-col gap-4">
        {stores?.map((s) => <StoreVisibility key={s.id} store={s} />)}
      </div>
    </Section>
  );
}

function StoreVisibility({ store }: { store: StoreRow }) {
  const [saved, setSaved] = useState(store.visibility);
  const [value, setValue] = useState(store.visibility);
  const act = useAction();
  async function save() {
    const r = await act.run(() => api<{ visibility: ShiftVisibility }>("shift-visibility/stores", { method: "POST", body: { storeId: store.id, visibility: value } }), "公開範囲を保存しました");
    if (r.ok) {
      setSaved(r.data.visibility);
      setValue(r.data.visibility);
    }
  }
  return (
    <fieldset className="min-w-0 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-bold">{store.name}</legend>
      <div className="flex flex-col gap-2">
        {SHIFT_VISIBILITIES.map((v) => (
          <label key={v} className="flex min-h-11 cursor-pointer items-start gap-2 text-sm">
            <input
              type="radio"
              name={`vis-${store.id}`}
              className="mt-1 size-4 shrink-0"
              checked={value === v}
              onChange={() => { setValue(v); act.markUnsaved(); }}
            />
            <span className="min-w-0">
              <span className="font-semibold">{SHIFT_VISIBILITY_LABELS[v].label}</span>
              {v === "own_only" && <span className="text-muted-foreground">(初期設定)</span>}
              <span className="block text-muted-foreground">{SHIFT_VISIBILITY_LABELS[v].description}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="mt-2">
        <Button type="button" className="h-11" disabled={value === saved || act.phase === "saving"} onClick={save} aria-label={`${store.name}の公開範囲を保存`}>保存</Button>
        <StatusLine phase={act.phase} message={act.message} />
      </div>
    </fieldset>
  );
}

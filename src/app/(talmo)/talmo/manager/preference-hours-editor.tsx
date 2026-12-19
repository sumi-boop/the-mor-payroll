"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { preferenceHoursLabel, type PreferenceHours } from "@/lib/talmo/preference-hours";
import { Field, StatusLine, api, selectCls, useAction } from "../kit";

const modeLabel = { within: "営業時間内で選ぶ", fixed: "開始・終了を固定" } as const;

export function PreferenceHoursEditor({ storeId, hours, onChanged }: {
  storeId: string;
  hours: PreferenceHours | null;
  onChanged: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<"none" | PreferenceHours["mode"]>("none");
  const [open, setOpen] = useState("");
  const [close, setClose] = useState("");
  const act = useAction();
  const busy = act.phase === "saving";

  function edit() {
    setMode(hours?.mode ?? "none");
    setOpen(hours?.open ?? "");
    setClose(hours?.close ?? "");
    act.setPhase("idle");
    setEditing(true);
  }

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const result = await act.run(() => api("manager/preference-hours", {
      method: "POST", body: { storeId, hours: mode === "none" ? null : { mode, open, close } },
    }), "店舗の勤務希望ルールを保存しました");
    if (result.ok) {
      await onChanged();
      setEditing(false);
    }
  }

  return (
    <div className="mt-3 border-b border-talmo-divider pb-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <p className="text-sm">
          <span className="mr-2 font-medium">店舗の勤務希望</span>
          <span className="text-muted-foreground" data-testid="manager-preference-hours">
            {hours ? `${preferenceHoursLabel(hours)}　${modeLabel[hours.mode]}` : "時間の制限なし"}
          </span>
        </p>
        {!editing && <Button type="button" variant="ghost" className="min-h-11 px-2 text-primary" onClick={edit}>営業時間と提出ルールを設定</Button>}
      </div>
      {editing && (
        <form className="mt-3 space-y-3" onSubmit={save}>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="勤務希望のルール" htmlFor="ph-mode">
              <select id="ph-mode" className={selectCls} value={mode} disabled={busy} onChange={(e) => setMode(e.target.value as typeof mode)}>
                <option value="none">時間の制限なし</option>
                <option value="within">営業時間内で選ぶ</option>
                <option value="fixed">開始・終了を固定</option>
              </select>
            </Field>
            {mode !== "none" && (
              <>
                <Field label="開店時刻" htmlFor="ph-open"><Input id="ph-open" type="time" required disabled={busy} value={open} onChange={(e) => setOpen(e.target.value)} /></Field>
                <Field label="閉店時刻" htmlFor="ph-close"><Input id="ph-close" type="time" required disabled={busy} value={close} onChange={(e) => setClose(e.target.value)} /></Field>
              </>
            )}
          </div>
          {mode !== "none" && open && close && close < open && <p className="text-xs text-muted-foreground">閉店は翌日です。</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy}>店舗のルールを保存</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => { setEditing(false); act.setPhase("idle"); }}>キャンセル</Button>
          </div>
        </form>
      )}
      <StatusLine phase={act.phase} message={act.message} />
    </div>
  );
}

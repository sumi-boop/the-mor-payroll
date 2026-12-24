"use client";

/**
 * 給与担当: 従業員の基礎情報の入力状況と、年末調整用CSVの出力。
 * - 口座番号は一覧にも既定のCSVにも出さない。完全な口座番号を含めるCSVは、別の操作・確認ダイアログ・確認の入力が必要(監査ログに残る)。
 * - 振込先CSVは既存の「出力」タブ(振込一覧)の経路だけを使う。
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { type ApiOutcome, Section, StateBadge, StatusLine, api, fetchWithStepUp, useAction } from "../kit";

type Row = { employeeId: string; employeeNumber: string; name: string; registered: boolean; updatedAt: string | null; complete: boolean; missing: string[] };
type ListRes = { maxExport: number; total: number; completeCount: number; employees: Row[] };

const CONFIRM_WORD = "口座番号を含める";

async function download(path: string, body: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetchWithStepUp(`/api/talmo/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) return { ok: false, error: ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "出力に失敗しました" };
    const blob = await res.blob();
    const name = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name ? decodeURIComponent(name) : "export.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return { ok: true };
  } catch {
    return { ok: false, error: "通信に失敗しました" };
  }
}

export function PrivateProfilesPanel() {
  const [data, setData] = useState<ListRes | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState(false);
  const [typed, setTyped] = useState("");
  const act = useAction();

  const apply = useCallback((r: ApiOutcome<ListRes>) => {
    if (r.ok) setData(r.data);
    else {
      act.setPhase("error");
      act.setMessage(`失敗: ${r.error}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    void api<ListRes>("payroll/private-profiles").then(apply);
  }, [apply]);

  if (!data) return act.phase === "error" ? <StatusLine phase={act.phase} message={act.message} /> : <p className="text-sm">読み込み中…</p>;

  const registered = data.employees.filter((e) => e.registered);
  const ids = [...selected];
  const toggle = (id: string) => setSelected((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  async function exportBase() {
    await act.run(async () => {
      const r = await download("payroll/private-profiles/export", { employeeIds: ids });
      return r.ok ? { ok: true as const, data: null } : { ok: false as const, error: r.error, status: 0 };
    }, "CSVを出力しました");
  }
  async function exportWithBank() {
    setDialog(false);
    await act.run(async () => {
      const r = await download("payroll/private-profiles/export-with-bank", { employeeIds: ids, confirm: "INCLUDE_FULL_BANK_ACCOUNT" });
      return r.ok ? { ok: true as const, data: null } : { ok: false as const, error: r.error, status: 0 };
    }, "口座番号を含むCSVを出力しました(監査ログに記録されます)");
    setTyped("");
  }

  return (
    <>
      <Section title="入力状況">
        <p className="text-sm">
          在籍 {data.total}人のうち、必須項目が入力済み <span className="font-bold tabular-nums">{data.completeCount}</span>人
        </p>
        <p className="mt-1 text-xs text-muted-foreground">口座番号は表示しません。マイナンバーは扱いません。</p>
      </Section>

      <Section title="従業員を選んで出力">
        {data.employees.length === 0 ? <p className="text-sm text-muted-foreground">在籍中の従業員がいません</p> : (
          <ul className="flex flex-col divide-y divide-border border-y border-border">
            {data.employees.map((e) => (
              <li key={e.employeeId} className="flex items-start gap-3 py-2 text-sm">
                <Checkbox
                  className="mt-1" disabled={!e.registered} checked={selected.has(e.employeeId)}
                  onCheckedChange={() => toggle(e.employeeId)} aria-label={`${e.name}を選ぶ`}
                />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{e.employeeNumber ? `${e.employeeNumber} ` : ""}{e.name}</p>
                  {!e.registered ? <p className="text-xs text-warn-text">未登録</p> : e.complete ? <p className="text-xs text-muted-foreground">必須項目は入力済み</p> : <p className="text-xs text-warn-text">未入力(必須): {e.missing.join("、")}</p>}
                </div>
                {e.registered ? (e.complete ? <StateBadge kind="ok">入力済み</StateBadge> : <StateBadge kind="warn">一部未入力</StateBadge>) : <StateBadge kind="warn">未登録</StateBadge>}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setSelected(new Set(registered.slice(0, data.maxExport).map((e) => e.employeeId)))}>登録済みをすべて選ぶ</Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setSelected(new Set())}>選択を解除</Button>
        </div>
      </Section>

      <Section title="CSV出力">
        <p className="mb-2 text-xs text-muted-foreground">{ids.length}人を選択中(上限 {data.maxExport}人)。UTF-8(BOM付き)。年末調整の基礎情報用で、口座情報は含まれません。</p>
        <Button type="button" className="h-11" disabled={ids.length === 0 || ids.length > data.maxExport || act.phase === "saving"} onClick={() => void exportBase()}>年末調整用CSVを出力</Button>
        <StatusLine phase={act.phase} message={act.message} />
        <div className="mt-6 border-t border-border pt-3">
          <h3 className="text-sm font-bold text-warn-text">完全な口座番号を含めるCSV(特別な操作)</h3>
          <p className="mt-1 text-xs text-muted-foreground">通常は使いません。振込は「出力」タブの振込一覧を使ってください。この操作は監査ログに残ります。</p>
          <Button type="button" variant="outline" className="mt-2" disabled={ids.length === 0 || ids.length > data.maxExport || act.phase === "saving"} onClick={() => setDialog(true)}>
            口座番号を含めて出力…
          </Button>
        </div>
      </Section>

      <Dialog open={dialog} onOpenChange={(o) => { setDialog(o); if (!o) setTyped(""); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>完全な口座番号を含めて出力します</DialogTitle>
            <DialogDescription>
              選択した{ids.length}人の口座番号がCSVに含まれます。ファイルの取り扱い(保管場所・共有・削除)に注意してください。この操作は監査ログに記録されます。
            </DialogDescription>
          </DialogHeader>
          <label className="flex flex-col gap-1 text-sm">
            続けるには「{CONFIRM_WORD}」と入力してください
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setDialog(false)}>やめる</Button>
            <Button type="button" disabled={typed !== CONFIRM_WORD} onClick={() => void exportWithBank()}>出力する</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

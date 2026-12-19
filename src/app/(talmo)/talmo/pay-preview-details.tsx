"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { type PayPreview } from "@/lib/talmo/payPreview";
import { api, dayLabel, minutesLabel, yen } from "./kit";

export function PayPreviewDetails({ path }: { path: string }) {
  const [result, setResult] = useState<PayPreview | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "ok" | "error">("idle");
  async function reveal() {
    setState("loading");
    const response = await api<PayPreview>(path);
    setResult(response.ok ? response.data : null);
    setState(response.ok ? "ok" : "error");
  }
  return (
    <div className="space-y-2 text-sm" data-testid="pay-preview">
      {result === null && (
        <Button type="button" size="sm" variant="outline" className="min-h-10" disabled={state === "loading"} onClick={() => void reveal()}>
          {state === "loading" ? "支給額を確認中…" : state === "error" ? "もう一度読み込む" : "支給見込みを表示"}
        </Button>
      )}
      <div aria-live="polite">
        {state === "error" && <p>支給額を表示できませんでした。</p>}
        {result?.status === "unavailable" && <p>{result.reason}</p>}
        {result?.status === "finalized" && (
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 tabular-nums">
            <div><dt className="text-muted-foreground">確定した手取り額</dt><dd className="font-bold">{yen(result.net)}</dd></div>
            <div><dt className="text-muted-foreground">{result.version > 1 ? "今回の支給差額" : "今回の支給額"}</dt><dd className="font-bold">{yen(result.payable)}</dd></div>
            <div><dt className="text-muted-foreground">支給日</dt><dd>{dayLabel(result.payDate)}</dd></div>
          </dl>
        )}
        {result?.status === "estimate" && (
          <>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 tabular-nums">
              <div><dt className="text-muted-foreground">総支給見込み</dt><dd className="font-bold">{yen(result.gross)}</dd></div>
              <div>
                <dt className="text-muted-foreground">{result.method === "transfer" ? "振込見込み" : result.method === "cash" ? "手渡し見込み" : "手取り見込み"}</dt>
                <dd className="font-bold">{result.net === null ? "控除を確認中" : yen(result.net)}</dd>
              </div>
            </dl>
            <p className="mt-2 text-xs text-muted-foreground">実績 {minutesLabel(result.actualMinutes)} ＋ 確定シフト {minutesLabel(result.futureMinutes)}。週40時間の通常の労働時間制での試算です。</p>
          </>
        )}
      </div>
    </div>
  );
}

"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { PLAN_LABEL, PLANS, type Plan } from "@/lib/billing/plans";
import { CONTACT_PHONE, CONTACT_PHONE_HREF } from "@/lib/contact";

type Status = { plan: Plan | null; status: string; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; inGrace: boolean; complimentary: boolean };
type View = { kind: "loading" } | { kind: "anonymous" } | { kind: "forbidden" } | { kind: "ready"; status: Status };

const STATUS_LABEL: Record<string, string> = {
  none: "未契約",
  incomplete: "お手続き中(決済の反映待ち)",
  trialing: "ご契約中",
  active: "ご契約中",
  past_due: "お支払いの確認が必要です",
  unpaid: "お支払いの確認が必要です",
  paused: "一時停止中",
  canceled: "解約済み",
  incomplete_expired: "お手続きの期限が切れました",
};

export function PlanActions({ accepting }: { accepting: boolean }) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let alive = true;
    fetch("/api/billing/status", { cache: "no-store" })
      .then(async (r) => {
        if (!alive) return;
        if (r.status === 401) return setView({ kind: "anonymous" });
        if (r.status === 403) return setView({ kind: "forbidden" });
        if (!r.ok) throw new Error("status");
        setView({ kind: "ready", status: (await r.json()) as Status });
      })
      .catch(() => alive && setView({ kind: "anonymous" }));
    return () => {
      alive = false;
    };
  }, []);

  async function go(path: string, body?: object) {
    setBusy(true);
    setMessage("");
    try {
      const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
      const data = (await r.json().catch(() => ({}))) as { url?: string; error?: string };
      if (r.ok && data.url) {
        window.location.assign(data.url);
        return;
      }
      setMessage(data.error ?? "処理に失敗しました。時間をおいて再度お試しください");
    } catch {
      setMessage("処理に失敗しました。時間をおいて再度お試しください");
    }
    setBusy(false);
  }

  if (view.kind === "loading") return <p className="mt-6 text-sm text-muted-foreground">契約の状態を確認しています…</p>;
  if (view.kind === "anonymous")
    return (
      <div className="mt-6 space-y-2 text-sm">
        <p>
          初めての方は、窓口(電話: <a href={CONTACT_PHONE_HREF} className="text-primary underline">{CONTACT_PHONE}</a>)で初回のアカウント発行を受けてください。
        </p>
        <p>
          お申込みには<Link href="/login?next=/pricing" className="text-primary underline">ログイン</Link>(給与担当)が必要です。
        </p>
      </div>
    );
  if (view.kind === "forbidden") return <p className="mt-6 text-sm">お申込み・契約の管理は、給与担当の方のみ行えます。</p>;

  const s = view.status;
  const subscribed = ["trialing", "active", "past_due", "unpaid", "paused"].includes(s.status);
  // 無償利用: 申込みの導線は出さない。有料契約が残っている場合だけ、その状態と解約の導線を併せて表示する
  return (
    <div className="mt-6">
      {s.complimentary && (
        <p className="mb-2 text-sm">
          <span className="font-bold">無償利用</span>のため、お申込みは不要です。
          {subscribed && <span className="font-bold text-warn-text">別に有料契約が残っています。解約は「契約の管理」から行ってください。</span>}
        </p>
      )}
      {(!s.complimentary || subscribed) && <p className="text-sm">
        契約の状態: <span className="font-bold">{STATUS_LABEL[s.status] ?? "確認中"}</span>
        {s.plan && <span>({PLAN_LABEL[s.plan]})</span>}
        {s.currentPeriodEnd && <span>・現在の期間の終了: {new Date(s.currentPeriodEnd).toLocaleDateString("ja-JP")}</span>}
        {s.cancelAtPeriodEnd && <span className="font-bold text-warn-text">・期間の終了で解約されます</span>}
      </p>}
      <div className="mt-4 flex flex-wrap gap-3">
        {subscribed ? (
          <Button type="button" disabled={busy} onClick={() => go("/api/billing/portal")}>契約の管理(変更・解約・お支払い方法)</Button>
        ) : (
          !s.complimentary &&
          PLANS.map((p) => (
            <Button key={p} type="button" disabled={busy || !accepting} onClick={() => go("/api/billing/checkout", { plan: p })}>
              {PLAN_LABEL[p]}を申し込む
            </Button>
          ))
        )}
      </div>
      {message && <p role="alert" className="mt-3 text-sm font-bold text-error-text">{message}</p>}
    </div>
  );
}

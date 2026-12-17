"use client";

/** 通知の配信履歴・失敗・再試行と、メール送信/定時実行の設定状態(給与担当) */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Field, Section, StateBadge, StatusLine, api, selectCls, useAction } from "../kit";

type Overview = {
  config: { email: { configured: boolean; provider: string | null; reason: string | null }; secretLinksByEmail: boolean; publicBaseUrl: boolean; piiKey: boolean; scheduler: { secretConfigured: boolean } };
  scheduler: { secretConfigured: boolean; lastTickAt: string | null; state: "unconfigured" | "never_run" | "stale" | "ok" };
  counts: { channel: string; status: string; count: number }[];
};
type Delivery = {
  id: string; channel: string; kindLabel: string; status: string; statusLabel: string; blockedLabel: string | null; attempts: number; errorCode: string | null;
  subject: string; recipientName: string; sentAt: string | null; createdAt: string; retryable: boolean;
};
type Page = { items: Delivery[]; nextCursor: string | null };

const REASON: Record<string, string> = {
  not_set: "メール送信の設定がありません(TALMO_EMAIL_PROVIDER 未設定)",
  unknown_provider: "メール送信の種類が正しくありません",
  missing_settings: "メール送信の設定(送信元・APIキー)が不足しています",
  capture_in_production: "本番では試験用の送信方式(capture)は使えません",
};
const KIND: Record<string, "ok" | "warn" | "error" | "info" | "done"> = { sent: "ok", queued: "info", sending: "info", blocked: "warn", failed: "error", expired: "done", canceled: "done" };
const dt = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function NotificationAdminPanel() {
  const [ov, setOv] = useState<Overview | null>(null);
  const [items, setItems] = useState<Delivery[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [channel, setChannel] = useState("email");
  const act = useAction();

  const loadOverview = useCallback(async () => {
    const r = await api<Overview>("notification-admin/overview");
    if (r.ok) setOv(r.data);
  }, []);
  const loadList = useCallback(async (reset: boolean, from?: string | null) => {
    const q = new URLSearchParams({ limit: "20" });
    if (status) q.set("status", status);
    if (channel) q.set("channel", channel);
    if (!reset && from) q.set("cursor", from);
    const r = await api<Page>(`notification-admin/deliveries?${q}`);
    if (r.ok) {
      setItems((cur) => (reset || !cur ? r.data.items : [...cur, ...r.data.items]));
      setCursor(r.data.nextCursor);
    }
  }, [status, channel]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadOverview();
  }, [loadOverview]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadList(true);
  }, [loadList]);

  async function retry(d: Delivery) {
    const r = await act.run(() => api("notification-admin/deliveries/retry", { method: "POST", body: { id: d.id } }), "再試行を依頼しました(次の送信処理で送られます)");
    if (r.ok) {
      await loadOverview();
      await loadList(true);
    }
  }

  const n = (ch: string, st: string) => ov?.counts.find((c) => c.channel === ch && c.status === st)?.count ?? 0;
  return (
    <Section title="通知の配信状況">
      {!ov ? <p className="text-sm">読み込み中…</p> : (
        <div className="flex flex-col gap-2">
          {ov.config.email.configured ? (
            <Alert variant="success"><AlertDescription>✓ メール送信: 設定済み({ov.config.email.provider})</AlertDescription></Alert>
          ) : (
            <Alert variant="warn"><AlertDescription>⚠ メール送信は未設定です。{REASON[ov.config.email.reason ?? "not_set"]}。アプリ内のお知らせは届きますが、メールは「保留」のまま送られません。招待・パスワード再発行は「リンクをコピー」で共有できます。</AlertDescription></Alert>
          )}
          {!ov.config.secretLinksByEmail && <Alert variant="warn"><AlertDescription>⚠ 招待・再設定メールにリンクを載せる準備が未完了です(公開URL: {ov.config.publicBaseUrl ? "設定済み" : "未設定"} / 暗号鍵: {ov.config.piiKey ? "設定済み" : "未設定"})。リンクのコピーで共有してください。</AlertDescription></Alert>}
          {ov.scheduler.state === "unconfigured" && <Alert variant="warn"><AlertDescription>⚠ 定時実行は未設定です(TALMO_SCHEDULER_SECRET)。シフト希望の「提出期限が近い」「締切」の通知は、外部の定期実行を設定するまで作られません。</AlertDescription></Alert>}
          {ov.scheduler.state === "never_run" && <Alert variant="warn"><AlertDescription>⚠ 定時実行のシークレットは設定済みですが、まだ一度も実行されていません。外部の定期実行(cron)を確認してください。</AlertDescription></Alert>}
          {ov.scheduler.state === "stale" && <Alert variant="error"><AlertDescription>✕ 定時実行が止まっています(最終実行 {ov.scheduler.lastTickAt ? dt(ov.scheduler.lastTickAt) : "-"})。外部の定期実行(cron)を確認してください。</AlertDescription></Alert>}
          {ov.scheduler.state === "ok" && <Alert variant="success"><AlertDescription>✓ 定時実行: 正常(最終実行 {ov.scheduler.lastTickAt ? dt(ov.scheduler.lastTickAt) : "-"})</AlertDescription></Alert>}
          <p className="text-sm">メール: 送信済み {n("email", "sent")}件 / 送信待ち {n("email", "queued")}件 / 保留 {n("email", "blocked")}件 / 失敗 {n("email", "failed")}件</p>
        </div>
      )}

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <Field label="種類" htmlFor="nd-channel">
          <select id="nd-channel" className={selectCls} value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="email">メール</option>
            <option value="in_app">アプリ内</option>
            <option value="">すべて</option>
          </select>
        </Field>
        <Field label="状態" htmlFor="nd-status">
          <select id="nd-status" className={selectCls} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">すべて</option>
            <option value="queued">送信待ち</option>
            <option value="blocked">保留</option>
            <option value="failed">失敗</option>
            <option value="sent">送信済み</option>
            <option value="expired">期限切れ</option>
            <option value="canceled">取消</option>
          </select>
        </Field>
      </div>
      <StatusLine phase={act.phase} message={act.message} />
      <h3 className="mt-4 text-sm font-bold">配信履歴</h3>
      {!items ? <p className="text-sm">読み込み中…</p> : items.length === 0 ? <p className="text-sm text-muted-foreground">該当する配信はありません</p> : (
        <ul className="mt-2 flex flex-col gap-2">
          {items.map((d) => (
            <li key={d.id} className="rounded-md border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <StateBadge kind={KIND[d.status] ?? "info"}>{d.statusLabel}</StateBadge>
                <span className="text-sm font-semibold">{d.kindLabel}</span>
                <span className="text-xs text-muted-foreground">{d.channel === "email" ? "メール" : "アプリ内"} → {d.recipientName}</span>
                <span className="ml-auto text-xs text-muted-foreground">{dt(d.createdAt)}</span>
              </div>
              <p className="mt-1 text-sm">{d.subject}</p>
              {d.blockedLabel && <p className="text-sm text-warn-text">{d.blockedLabel}</p>}
              {d.errorCode && <p className="text-xs text-error-text">エラー: {d.errorCode}(試行{d.attempts}回)</p>}
              {d.retryable && <Button variant="outline" size="sm" className="mt-2" onClick={() => retry(d)} disabled={act.phase === "saving"}>再試行</Button>}
            </li>
          ))}
        </ul>
      )}
      {cursor && <Button variant="outline" className="mt-3 h-10 w-full" onClick={() => loadList(false, cursor)}>もっと見る</Button>}
    </Section>
  );
}

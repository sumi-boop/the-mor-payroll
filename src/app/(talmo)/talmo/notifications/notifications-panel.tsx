"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Section, StateBadge, StatusLine, api, useAction } from "../kit";

type Item = { id: string; type: string; title: string; body: string; linkPath: string | null; createdAt: string; readAt: string | null };
type Page = { items: Item[]; nextCursor: string | null; unreadCount: number };
type Prefs = { emailContact: "none" | "unverified" | "verified"; items: { type: string; label: string; emailEnabled: boolean }[]; securityNotice: string };

const when = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function NotificationsPanel() {
  return (
    <div className="flex flex-col gap-6">
      <Inbox />
      <Preferences />
    </div>
  );
}

function Inbox() {
  const router = useRouter();
  const [items, setItems] = useState<Item[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const act = useAction();

  const load = useCallback(async (reset: boolean, from?: string | null) => {
    const q = new URLSearchParams({ limit: "20" });
    if (onlyUnread) q.set("unread", "1");
    if (!reset && from) q.set("cursor", from);
    const r = await api<Page>(`notifications?${q}`);
    if (!r.ok) {
      act.setPhase("error");
      act.setMessage(`失敗: ${r.error}`);
      return;
    }
    setItems((cur) => (reset || !cur ? r.data.items : [...cur, ...r.data.items]));
    setCursor(r.data.nextCursor);
    setUnread(r.data.unreadCount);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlyUnread]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(true);
  }, [load]);

  async function open(n: Item) {
    if (!n.readAt) await api("notifications/read", { method: "POST", body: { ids: [n.id] } });
    if (n.linkPath) router.push(n.linkPath);
    else await load(true);
  }
  async function readAll() {
    const r = await act.run(() => api("notifications/read", { method: "POST", body: { all: true } }), "すべて既読にしました");
    if (r.ok) {
      await load(true);
      window.dispatchEvent(new Event("talmo:notifications-changed"));
    }
  }

  return (
    <Section title={`受信箱${unread > 0 ? `(未読${unread}件)` : ""}`}>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-5 w-5" checked={onlyUnread} onChange={(e) => setOnlyUnread(e.target.checked)} />
          未読だけ表示
        </label>
        <Button variant="outline" className="h-10" disabled={unread === 0 || act.phase === "saving"} onClick={readAll}>すべて既読にする</Button>
      </div>
      <StatusLine phase={act.phase} message={act.message} />
      {!items ? (
        <p className="text-sm">読み込み中…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{onlyUnread ? "未読のお知らせはありません" : "お知らせはまだありません"}</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {items.map((n) => (
            <li key={n.id}>
              <button
                type="button"
                onClick={() => open(n)}
                className={`w-full rounded-md border p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${n.readAt ? "border-border" : "border-primary"}`}
              >
                <span className="flex flex-wrap items-center gap-2">
                  {!n.readAt && <StateBadge kind="ok">未読</StateBadge>}
                  <span className="text-sm font-semibold">{n.title}</span>
                  <span className="ml-auto text-xs text-muted-foreground">{when(n.createdAt)}</span>
                </span>
                <span className="mt-1 block text-sm">{n.body}</span>
                {n.linkPath && <span className="mt-1 block text-xs text-primary underline">開いて確認する</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {cursor && <Button variant="outline" className="mt-3 h-11 w-full" onClick={() => load(false, cursor)}>もっと見る</Button>}
    </Section>
  );
}

function Preferences() {
  const [p, setP] = useState<Prefs | null>(null);
  const act = useAction();
  const load = useCallback(async () => {
    const r = await api<Prefs>("notifications/preferences");
    if (r.ok) setP(r.data);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  function toggle(type: string, v: boolean) {
    setP((cur) => (cur ? { ...cur, items: cur.items.map((i) => (i.type === type ? { ...i, emailEnabled: v } : i)) } : cur));
    act.markUnsaved();
  }
  async function save() {
    if (!p) return;
    await act.run(() => api("notifications/preferences", { method: "POST", body: { items: p.items.map((i) => ({ type: i.type, emailEnabled: i.emailEnabled })) } }), "保存済み(メール通知の設定)");
    await load();
  }

  return (
    <Section title="メールでの通知設定">
      {!p ? (
        <p className="text-sm">読み込み中…</p>
      ) : (
        <div className="flex flex-col gap-3">
          {p.emailContact === "none" && <Alert variant="warn"><AlertDescription>メールアドレスが登録されていないため、メールでは届きません(アプリ内のお知らせは届きます)。登録は管理者に依頼してください。</AlertDescription></Alert>}
          {p.emailContact === "unverified" && <Alert variant="warn"><AlertDescription>メールアドレスが未確認のため、確認が済むまでメールは届きません(パスワード再設定メールからの操作で確認されます)。</AlertDescription></Alert>}
          <ul className="flex flex-col gap-2">
            {p.items.map((i) => (
              <li key={i.type}>
                <label className="flex min-h-11 items-center gap-3 rounded-md border border-border px-3 py-2 text-sm">
                  <input type="checkbox" className="h-5 w-5" checked={i.emailEnabled} onChange={(e) => toggle(i.type, e.target.checked)} />
                  <span>{i.label}をメールでも受け取る</span>
                </label>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{p.securityNotice}</p>
          <div>
            <Button className="h-11" onClick={save} disabled={act.phase === "saving"}>設定を保存</Button>
          </div>
          <StatusLine phase={act.phase} message={act.message} />
        </div>
      )}
    </Section>
  );
}

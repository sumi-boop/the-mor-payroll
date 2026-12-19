"use client";

/**
 * 店舗の共用端末のQR表示を、開始・停止する画面(店長=担当店舗、給与担当=自法人の店舗)。
 * - 開始には追加認証(認証アプリのコード)が要る。共用端末へは「表示専用の資格」を含むリンクだけを渡す
 *   (ログイン情報は渡さない・端末に残さない)。リンクは開始した直後の1回だけ表示し、この画面を離れると消える。
 * - 表示は最長12時間。停止するとQRの更新と打刻の両方が止まる。
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { QrCode } from "@/app/account/two-factor/qr-code";
import { Section, StatusLine, api, hhmm, useAction } from "./kit";

type StoreRow = { id: string; name: string };
type DisplaySession = { id: string; storeId: string; createdAt: string; expiresAt: string };
type Started = { id: string; storeId: string; expiresAt: string; pairingUrl: string };

export function PunchDisplayPanel() {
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
    <Section title="打刻用QRの表示(店舗の共用端末)">
      <p className="text-sm text-muted-foreground">
        従業員は、この画面で開始した表示のQRをスマホの標準カメラで読み取って打刻します。QRは30秒ごとに更新され、有効期限は最長45秒です。
        表示は最長12時間で、停止するとすぐに使えなくなります。<strong className="text-foreground">共用端末には個人情報や管理機能のログイン情報を残しません。</strong>
        表示中のQRをその場で他の人に見せる行為は防げないため、画面は店舗のスタッフの目が届く場所に置いてください。
      </p>
      {error && <p role="alert" className="mt-3 text-sm text-error-text">読み込みに失敗しました: {error}</p>}
      {!stores && !error && <p className="mt-3 text-sm">読み込み中…</p>}
      {stores && stores.length === 0 && <p className="mt-3 text-sm text-muted-foreground">対象の店舗がありません</p>}
      <div className="mt-3 flex flex-col gap-4">
        {stores?.map((s) => <StoreDisplay key={s.id} store={s} />)}
      </div>
    </Section>
  );
}

function StoreDisplay({ store }: { store: StoreRow }) {
  const [sessions, setSessions] = useState<DisplaySession[]>([]);
  const [started, setStarted] = useState<Started | null>(null);
  const act = useAction();

  const load = useCallback(async () => {
    const r = await api<DisplaySession[]>(`punch-display/sessions?storeId=${encodeURIComponent(store.id)}`);
    if (r.ok) setSessions(r.data);
  }, [store.id]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function start() {
    const r = await act.run(() => api<Started>("punch-display/start", { method: "POST", body: { storeId: store.id } }), "表示を開始しました");
    if (r.ok) setStarted(r.data);
    await load();
  }
  async function stop(id: string) {
    const r = await act.run(() => api("punch-display/stop", { method: "POST", body: { id } }), "表示を停止しました");
    if (r.ok && started?.id === id) setStarted(null);
    await load();
  }

  return (
    <div className="min-w-0 rounded-md border border-border p-3">
      <h3 className="text-sm font-bold">{store.name}</h3>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button type="button" className="h-11" disabled={act.phase === "saving"} onClick={start} aria-label={`${store.name}のQR表示を開始`}>表示を開始(追加認証あり)</Button>
      </div>
      <StatusLine phase={act.phase} message={act.message} />
      {started && (
        <div className="mt-3 flex flex-col gap-2 rounded-md border border-border bg-muted p-3 text-sm" data-testid="pairing">
          <p className="font-semibold">共用端末でこのリンクを開いてください(この画面を離れると表示されません)</p>
          <p className="text-muted-foreground">端末のカメラでこのQRを読み取るか、リンクを端末へ送って開きます。開いたあとはこの画面を閉じて構いません。リンクは他の人に共有しないでください。</p>
          <QrCode value={started.pairingUrl} label="共用端末を接続するためのQR" />
          <input readOnly aria-label="共用端末の接続リンク" className="h-11 w-full rounded border border-border bg-background px-2 text-xs" value={started.pairingUrl} onFocus={(e) => e.currentTarget.select()} />
          <p className="text-muted-foreground">表示の終了予定: {hhmm(started.expiresAt)}</p>
        </div>
      )}
      <div className="mt-3">
        <h4 className="mb-1 text-xs font-semibold text-muted-foreground">表示中の端末</h4>
        {sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">表示中の端末はありません</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {sessions.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span>端末 {s.id.slice(-6)} / 開始 {hhmm(s.createdAt)} / 終了予定 {hhmm(s.expiresAt)}</span>
                <Button type="button" variant="destructive" className="h-11" disabled={act.phase === "saving"} onClick={() => stop(s.id)} aria-label={`端末 ${s.id.slice(-6)} の表示を停止`}>停止</Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

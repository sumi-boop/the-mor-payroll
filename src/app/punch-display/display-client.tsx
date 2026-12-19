"use client";

/**
 * 店舗の共用端末に表示する打刻用QR。ログインしない。資格は、店長・給与担当が開始時に渡した「表示専用トークン」だけ。
 * - トークンはURLのフラグメント(#t=)で受け取り、取り出した直後にURLから消す。画面のメモリにだけ持ち、
 *   localStorage・sessionStorage・Cookieには保存しない(再読込・閉じると失われ、開始した人が再度つなぐ)。
 * - 30秒ごとに新しいQR(有効期限は最長45秒)を取りに行く。停止・期限切れ・権限喪失(410)・資格の誤り(401)はQRを消して案内する。
 * - QRの中身はサーバーが署名した自サービスのHTTPSリンク。この画面は個人情報を一切表示・保持しない。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { QrCode } from "@/app/account/two-factor/qr-code";
import { useFragmentToken } from "@/app/(onboarding)/fragment-token";

type QrRes = { url: string; expiresAt: string; refreshSec: number; sessionExpiresAt: string; storeName: string };
type View = { kind: "loading" } | { kind: "unpaired" } | { kind: "qr"; qr: QrRes } | { kind: "stopped"; message: string } | { kind: "retry"; qr: QrRes | null };

const RETRY_MS = 5_000;

export function DisplayClient() {
  const token = useFragmentToken();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [left, setLeft] = useState<number | null>(null);
  const lastQr = useRef<QrRes | null>(null);

  const refresh = useCallback(async (t: string): Promise<number> => {
    try {
      const res = await fetch("/api/punch-display/qr", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: t }), cache: "no-store" });
      const j = (await res.json().catch(() => ({}))) as Partial<QrRes> & { error?: string };
      if (res.ok && j.url && j.expiresAt) {
        const qr = j as QrRes;
        lastQr.current = qr;
        setView({ kind: "qr", qr });
        return Math.max(5_000, (qr.refreshSec || 30) * 1000);
      }
      if (res.status === 401 || res.status === 410) {
        lastQr.current = null;
        setView({ kind: "stopped", message: j.error ?? "この表示は使えません" });
        return 0; // 更新を止める
      }
      // 一時的な失敗(429・5xx・通信)。表示中のQRは期限まで出し続け、短い間隔でやり直す
      setView({ kind: "retry", qr: lastQr.current });
      return RETRY_MS;
    } catch {
      setView({ kind: "retry", qr: lastQr.current });
      return RETRY_MS;
    }
  }, []);

  useEffect(() => {
    if (token === undefined) return;
    if (token === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setView({ kind: "unpaired" });
      return;
    }
    let alive = true;
    let timer: number | undefined;
    const loop = async () => {
      const next = await refresh(token);
      if (alive && next > 0) timer = window.setTimeout(loop, next);
    };
    void loop();
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [token, refresh]);

  // 表示中のQRの有効期限を過ぎたら消す(古いQRを出し続けない)。表示だけで、判定は常にサーバー
  const shown = view.kind === "qr" ? view.qr : view.kind === "retry" ? view.qr : null;
  useEffect(() => {
    if (!shown) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLeft(null);
      return;
    }
    const tick = () => setLeft(Math.ceil((new Date(shown.expiresAt).getTime() - Date.now()) / 1000));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [shown]);

  const valid = shown !== null && left !== null && left > 0;
  return (
    <main className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center gap-5 px-5 py-8 text-center">
      <h1 className="text-sm font-semibold text-primary">TALMO 打刻</h1>
      {view.kind === "loading" && <p>読み込み中…</p>}
      {view.kind === "unpaired" && (
        <p role="alert">この端末は表示につながっていません。店長または給与担当が「打刻QR表示」で開始したリンクを、この端末で開いてください。</p>
      )}
      {view.kind === "stopped" && <p role="alert" className="text-lg">{view.message}</p>}
      {shown && (
        <>
          <p className="max-w-full break-words text-2xl font-bold" data-testid="display-store">{shown.storeName}</p>
          <div className="grid aspect-square w-full max-w-64 place-items-center">
            {valid ? (
              <div className="grid w-full place-items-center" data-testid="display-qr">
                <QrCode value={shown.url} label={`${shown.storeName}の打刻用QR`} />
              </div>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">QRを更新しています…</p>
            )}
          </div>
          <p className="text-base">スマートフォンの標準カメラで読み取って打刻</p>
          <p className="text-xs text-muted-foreground">QRは30秒ごとに自動で更新されます{view.kind === "retry" && "(通信を再試行しています)"}</p>
        </>
      )}
      <p className="text-xs text-muted-foreground">表示を終了した後は、店長画面からつなぎ直してください。</p>
    </main>
  );
}

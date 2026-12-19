"use client";

/**
 * QR打刻の確認画面。流れ: QRを読む → この画面が開く → 店舗名・本人名・いま押せる操作を確認 → 本人が確定。
 * - QRのトークンはURLのフラグメントから取り出した直後にアドレスバーから消し、この画面のメモリにだけ持つ。
 *   保存(localStorage・sessionStorage・Cookie)もしない。画面を閉じる・再読込すると失われ、もう一度QRを読み取る。
 * - 打刻時刻はサーバーが記録する(端末の時計は使わない)。同じ操作の再送は同じキーで送り、二重に記録されない。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { StateBadge, api } from "../kit";

type Preview = {
  store: { id: string; name: string };
  employeeName: string;
  state: "off" | "working" | "break";
  allowed: string[];
  otherStoreInProgress: boolean;
  expiresAt: string;
  serverTime: string;
};
type Confirmed = { duplicate: boolean; type: string; occurredAt: string; needsReview?: boolean };

const LABEL: Record<string, string> = { clock_in: "出勤", break_start: "休憩開始", break_end: "休憩終了", clock_out: "退勤" };
const STATE_LABEL = { off: "勤務外", working: "勤務中", break: "休憩中" } as const;
const QR_FRAGMENT = /(?:^#|&)t=([A-Za-z0-9_-]{20,400}\.[A-Za-z0-9_-]{43})(?:&|$)/;
// 非セキュアなLAN開発オリジンでは crypto.randomUUID が無いため、標準の getRandomValues で16バイト(32桁hex)にする(暗号学的乱数)
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const RESCAN = "店舗の画面のQRを、スマホのカメラでもう一度読み取ってください。";

export function PunchConfirm() {
  // undefined=読み込み前 / token null=QRなし。seqは「読取」ごとに増え、同じ署名トークンの再読取も別の読取として区別する
  const [scan, setScan] = useState<{ token: string | null; seq: number } | undefined>(undefined);
  const token = scan === undefined ? undefined : scan.token;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<{ message: string; status: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Confirmed | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  // 同じ操作の再送には同じキーを使う。確定的な結果(成功・サーバーの拒否)で更新し、通信失敗(status 0)のときだけ再利用する
  const keys = useRef<Record<string, string>>({});

  // 開発時のStrictModeはeffectを2回実行する。2回目はURLが空なので、1回目に取り出した値をrefに保持して使う
  const taken = useRef<{ token: string | null; seq: number } | undefined>(undefined);
  // 最新の読取の番号。古い読取の通信応答が新しい読取の画面を上書きしないための判定に使う
  const latestSeq = useRef(0);
  useEffect(() => {
    const clearUrl = () => {
      // 取り出した直後にURLから消す(履歴・共有・スクリーンショットに残さない)。replaceStateではhashchangeは発火しない
      if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
    };
    if (taken.current === undefined) {
      const m = QR_FRAGMENT.exec(window.location.hash);
      latestSeq.current = 1;
      taken.current = { token: m ? m[1] : null, seq: 1 };
      clearUrl();
    }
    setScan(taken.current);

    // 同じ /talmo/punch でQRを読み直すと、フラグメントだけ変わる同一ドキュメント遷移になる。新しい読取として扱う
    const onHashChange = () => {
      const m = QR_FRAGMENT.exec(window.location.hash);
      if (!m) return;
      clearUrl();
      const seq = ++latestSeq.current;
      // 前の読取の完了・エラー・残り時間・プレビューを捨てる(古い操作ボタンを押せないようにする)
      setDone(null);
      setError(null);
      setRemaining(null);
      setPreview(null);
      setBusy(false);
      setScan({ token: m[1], seq });
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const loadPreview = useCallback(async (t: string, seq: number) => {
    const r = await api<Preview>("employee/punch/preview", { method: "POST", body: { token: t } });
    if (seq !== latestSeq.current) return;
    if (r.ok) {
      setPreview(r.data);
      setError(null);
    } else {
      setError({ message: r.error, status: r.status });
    }
  }, []);
  useEffect(() => {
    // 同じトークンでも読取(seq)が変われば、セッション状態を再確認する
    if (scan && typeof scan.token === "string") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      void loadPreview(scan.token, scan.seq);
    }
  }, [scan, loadPreview]);

  // QRの残り時間の目安(サーバーの有効期限まで)。0になったら再読取を案内する。表示だけで、判定は常にサーバー
  useEffect(() => {
    if (!preview || done) return;
    const tick = () => setRemaining(Math.max(0, Math.ceil((new Date(preview.expiresAt).getTime() - Date.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [preview, done]);

  async function confirm(type: string) {
    if (!token || busy) return;
    const seq = latestSeq.current;
    setBusy(true);
    const requestKey = (keys.current[type] ??= newKey());
    const r = await api<Confirmed>("employee/punch/confirm", { method: "POST", body: { token, type, requestKey } });
    // 再送キーの管理は読取に関係なく結果に従う。画面の更新は最新の読取のときだけ
    if (r.ok) delete keys.current[type];
    else if (r.status !== 0) delete keys.current[type];
    if (seq !== latestSeq.current) return;
    if (r.ok) {
      setDone(r.data);
      setError(null);
    } else {
      setError({ message: r.error, status: r.status });
    }
    setBusy(false);
  }

  if (token === undefined) return <p className="text-sm text-muted-foreground">読み込み中…</p>;
  if (token === null) {
    return (
      <Alert>
        <AlertDescription>
          打刻するには、店舗の画面に表示されたQRコードを、スマホの標準カメラで読み取ってください。{" "}
          <Link href="/talmo/employee" className="underline">個人ページへ戻る</Link>
        </AlertDescription>
      </Alert>
    );
  }

  if (done) {
    return (
      <div className="flex flex-col gap-4" data-testid="punch-done">
        <div className="rounded-lg bg-talmo-leaf p-4">
          <CheckCircle2 className="mb-2 size-6 text-primary" aria-hidden="true" />
          <p role="status" className="text-lg font-bold">{LABEL[done.type] ?? done.type}を記録しました{done.duplicate ? "(すでに記録済みです)" : ""}</p>
          <p className="mt-1 text-sm tabular-nums text-muted-foreground">記録した時刻: {new Date(done.occurredAt).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false })}</p>
        </div>
        {done.needsReview && (
          <Alert>
            <AlertDescription>公開シフトの時刻と離れている(またはシフトがない)ため、店長の確認に回りました。実際に働いた時刻と違う場合は「修正申請」から申告してください。</AlertDescription>
          </Alert>
        )}
        <Link href="/talmo/employee" className="inline-flex min-h-11 items-center self-start text-sm font-semibold text-primary underline">個人ページへ戻る</Link>
      </div>
    );
  }

  const rescan = error !== null && [400, 410].includes(error.status);
  return (
    <div className="flex flex-col gap-3">
      {error && (
        <Alert role="alert">
          <AlertDescription>
            {error.status === 401 ? "ログインしてから、もう一度QRを読み取ってください。" : error.message}
            {rescan && <> {RESCAN}</>}
            {error.status === 0 && " 通信できたら、そのままもう一度ボタンを押してください(二重には記録されません)。"}
          </AlertDescription>
        </Alert>
      )}
      {error?.status === 401 && <Link href="/login" className="text-sm underline">ログインへ</Link>}
      {!preview && !error && <p className="text-sm text-muted-foreground">確認しています…</p>}
      {preview && (
        <div className="flex flex-col gap-3">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 rounded-lg bg-talmo-paper p-4 text-sm">
            <dt className="text-muted-foreground">店舗</dt><dd className="break-words text-lg font-bold" data-testid="punch-store">{preview.store.name}</dd>
            <dt className="text-muted-foreground">本人</dt><dd className="break-words font-semibold" data-testid="punch-employee">{preview.employeeName}</dd>
            <dt className="text-muted-foreground">勤務状態</dt><dd><StateBadge kind={preview.state === "off" ? "info" : preview.state === "working" ? "ok" : "warn"}>{STATE_LABEL[preview.state]}</StateBadge></dd>
          </dl>
          {preview.otherStoreInProgress && (
            <Alert><AlertDescription>別の店舗で勤務中です。休憩・退勤は、勤務中の店舗のQRで行ってください。</AlertDescription></Alert>
          )}
          <div className="grid grid-cols-2 gap-2 sm:gap-3">
            {(["clock_in", "break_start", "break_end", "clock_out"] as const).map((t) => (
              <Button
                key={t}
                size="lg"
                className="h-14 text-base"
                variant={t === "clock_out" || !preview.allowed.includes(t) ? "outline" : "default"}
                disabled={!preview.allowed.includes(t) || busy || remaining === 0}
                onClick={() => confirm(t)}
              >
                {LABEL[t]}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {remaining === 0 ? `QRの有効期限が切れました。${RESCAN}` : remaining !== null ? `このQRはあと約${remaining}秒有効です。時刻はサーバーが記録します。` : ""}
          </p>
        </div>
      )}
    </div>
  );
}

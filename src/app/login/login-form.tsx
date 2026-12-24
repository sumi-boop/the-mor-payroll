"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";

const RESTORE_GUARD_KEY = "talmo-device-restore-at";
const RESTORE_GUARD_MS = 30_000;
const QR_PUNCH_PATH = "/talmo/punch";
const QR_FRAGMENT_ONLY = /^#t=[A-Za-z0-9_-]{20,400}\.[A-Za-z0-9_-]{43}$/;

/**
 * 「この端末でログインを保持」の自動復旧。成功したら元の相対URL(サーバーが検証した next)へ進む。
 * ループ防止: 1回の表示で1度だけ試し、直近30秒に試していれば試さない(復旧後に再びここへ戻されても、通常のログインを出す)。
 * フラグメント(#t=…。QR打刻のトークン)はサーバーへ送らず、遷移先へそのまま引き継ぐ。クエリ・ログには載せない。
 */
function useDeviceRestore(enabled: boolean, next: string | undefined) {
  const router = useRouter();
  const [restoring, setRestoring] = useState(enabled);
  const started = useRef(false);
  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    let recent = false;
    try {
      const at = Number(window.sessionStorage.getItem(RESTORE_GUARD_KEY) ?? "0");
      recent = Number.isFinite(at) && Date.now() - at < RESTORE_GUARD_MS;
      window.sessionStorage.setItem(RESTORE_GUARD_KEY, String(Date.now()));
    } catch {
      /* sessionStorage が使えない環境でも、1回の表示で1度しか試さない */
    }
    if (recent) {
      setRestoring(false);
      return;
    }
    // QR打刻のトークンは「payload.signature」(どちらもbase64url)。形式が合うものだけを持ち越す(打刻確認画面の QR_FRAGMENT と同じ形)
    const hash = QR_FRAGMENT_ONLY.test(window.location.hash) ? window.location.hash : "";
    (async () => {
      try {
        const res = await fetch("/api/auth/device/restore", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next ? { next } : {}),
        });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as { next?: string };
          const to = typeof data.next === "string" && data.next.startsWith("/") && !data.next.startsWith("//") ? data.next : "/";
          // フラグメントは、遷移先が正確に /talmo/punch(クエリ・サブパスなし)のときだけ引き継ぐ。トークンの寿命は変えない(再発行・延長はしない)
          router.replace(to === QR_PUNCH_PATH ? to + hash : to);
          router.refresh();
          return;
        }
      } catch {
        /* 通信エラー: 通常のログインへ */
      }
      setRestoring(false);
    })();
  }, [enabled, next, router]);
  return restoring;
}

export function LoginForm({ tryRestore = false, next }: { tryRestore?: boolean; next?: string }) {
  const router = useRouter();
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const restoring = useDeviceRestore(tryRestore, next);

  async function handleSubmit(e: React.FormEvent, endpoint = "/api/auth/login") {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ loginId, password }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "ログインに失敗しました");
        setLoading(false);
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { next?: string };
      // 2段階認証が必要なら、その画面へ(未完了のうちは業務の画面には進めない)
      router.push(typeof data.next === "string" && data.next.startsWith("/") && !data.next.startsWith("//") ? data.next : "/");
      router.refresh();
    } catch {
      setError("通信エラーが発生しました");
      setLoading(false);
    }
  }

  if (restoring) {
    return <p role="status" className="py-6 text-center text-sm text-muted-foreground">この端末のログイン状態を確認しています…</p>;
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      {error && (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="loginId">ログインID</Label>
        <Input
          id="loginId"
          name="loginId"
          autoComplete="username"
          className="h-12 text-base"
          value={loginId}
          onChange={(e) => setLoginId(e.target.value)}
          required
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="password">パスワード</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          className="h-12 text-base"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </div>
      <Button type="submit" disabled={loading} className="mt-2 h-12 text-base">
        {loading ? "ログイン中..." : "ログイン"}
      </Button>
      {/* 店長が、自分のシフト・希望・打刻だけをパスワードのみで使う入口。店長・給与の業務は上の通常のログイン(2段階認証)が必要 */}
      <div className="mt-2 flex flex-col gap-1.5 border-t border-border pt-4">
        <Button type="button" variant="outline" disabled={loading} className="h-12 text-base" onClick={(e) => void handleSubmit(e, "/api/auth/login/personal")}>
          店長のシフト・打刻用
        </Button>
        <p className="text-xs text-muted-foreground">従業員紐付けのある店長が、自分のシフト・打刻だけ使う入口です(パスワードのみ)。</p>
      </div>
    </form>
  );
}

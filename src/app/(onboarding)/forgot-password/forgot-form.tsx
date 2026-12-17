"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { fieldCls } from "../fragment-token";

export function ForgotForm() {
  const [loginId, setLoginId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/password-reset/request", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ loginId }) });
      const j = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      if (res.ok) setMessage(j.message ?? "受け付けました");
      else setError(j.error ?? "送信に失敗しました");
    } catch {
      setError("通信に失敗しました。もう一度お試しください");
    }
    setBusy(false);
  }

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-lg font-bold text-primary">パスワードの再設定</h1>
      {message ? (
        <Alert variant="success" role="status"><AlertDescription>{message}</AlertDescription></Alert>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-4">
          <p className="text-sm">ログインIDを入力してください。登録済みのメールアドレスに、再設定の案内(30分間有効)を送ります。</p>
          {error && <Alert variant="error" role="alert"><AlertDescription>{error}</AlertDescription></Alert>}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="loginId">ログインID</Label>
            <Input id="loginId" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required className={fieldCls} value={loginId} onChange={(e) => setLoginId(e.target.value)} />
          </div>
          <Button type="submit" disabled={busy} className="h-12 text-base">{busy ? "送信中…" : "再設定の案内を送る"}</Button>
          <p className="text-xs text-muted-foreground">メールアドレスを登録していない場合は、管理者(店長・給与担当)に再設定リンクの発行を依頼してください。</p>
        </form>
      )}
      <Link href="/login" className="text-sm text-primary underline">ログイン画面へ戻る</Link>
    </div>
  );
}

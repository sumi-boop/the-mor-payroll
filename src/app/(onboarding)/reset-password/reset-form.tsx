"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { fieldCls, useFragmentToken } from "../fragment-token";

type Info = { status: string; loginId?: string };
const STATUS_TEXT: Record<string, string> = {
  invalid: "リンクが正しくありません。メールのリンクをもう一度開くか、もう一度再設定を申請してください。",
  used: "このリンクはすでに使用されています。パスワードを変更済みの場合は、ログインしてください。",
  revoked: "このリンクは無効になりました。もう一度再設定を申請してください。",
  expired: "リンクの有効期限(30分)が切れています。もう一度再設定を申請してください。",
};

export function ResetForm() {
  const token = useFragmentToken();
  const [info, setInfo] = useState<Info | null>(null);
  const [f, setF] = useState({ password: "", confirmPassword: "" });
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (token === undefined) return;
    if (token === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setInfo({ status: "invalid" });
      return;
    }
    let alive = true;
    fetch("/api/auth/password-reset/inspect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) })
      .then((r) => r.json())
      .then((j: Info) => alive && setInfo(j))
      .catch(() => alive && setError("通信に失敗しました。電波の良い場所でもう一度開いてください"));
    return () => {
      alive = false;
    };
  }, [token]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/password-reset/complete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, ...f }) });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(j.error ?? "再設定に失敗しました");
        setBusy(false);
        return;
      }
      setDone(true);
    } catch {
      setError("通信に失敗しました。もう一度お試しください");
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="flex flex-col gap-4">
        <Alert variant="success"><AlertDescription>✓ パスワードを変更しました。ほかの端末のログインは自動的に解除されました。新しいパスワードでログインしてください。</AlertDescription></Alert>
        <Button asChild className="h-12 text-base"><Link href="/login?passwordChanged=1">ログイン画面へ</Link></Button>
      </div>
    );
  }
  if (!info) return <p className="text-sm" role="status">{error ?? "確認しています…"}</p>;
  if (info.status !== "valid") {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-lg font-bold text-primary">パスワードの再設定</h1>
        <Alert variant="error"><AlertDescription>{STATUS_TEXT[info.status] ?? STATUS_TEXT.invalid}</AlertDescription></Alert>
        <Link href="/forgot-password" className="text-sm text-primary underline">もう一度再設定を申請する</Link>
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-bold text-primary">新しいパスワードの設定</h1>
        <p className="mt-1 text-sm">ログインID: <span className="font-semibold">{info.loginId}</span></p>
      </div>
      {error && <Alert variant="error" role="alert"><AlertDescription>{error}</AlertDescription></Alert>}
      <input type="text" name="username" autoComplete="username" value={info.loginId ?? ""} readOnly hidden />
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="password">新しいパスワード</Label>
        <Input id="password" type={show ? "text" : "password"} autoComplete="new-password" required minLength={12} className={fieldCls} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        <p className="text-xs text-muted-foreground">12文字以上。ログインIDを含むもの、よく使われるパスワード、同じ文字の繰り返しや連番は使えません。</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="confirmPassword">新しいパスワード(確認)</Label>
        <Input id="confirmPassword" type={show ? "text" : "password"} autoComplete="new-password" required className={fieldCls} value={f.confirmPassword} onChange={(e) => setF({ ...f, confirmPassword: e.target.value })} />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="h-5 w-5" checked={show} onChange={(e) => setShow(e.target.checked)} />
        パスワードを表示する
      </label>
      <Button type="submit" disabled={busy} className="h-12 text-base">{busy ? "設定中…" : "パスワードを設定する"}</Button>
    </form>
  );
}

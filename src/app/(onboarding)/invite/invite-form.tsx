"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { fieldCls, useFragmentToken } from "../fragment-token";

type Info = { status: string; employeeName?: string; verifierKind?: "birth_date" | "employee_number" | "none"; role?: string; emailRegistered?: boolean };

const STATUS_TEXT: Record<string, string> = {
  invalid: "リンクが正しくありません。メールのリンクをもう一度開くか、管理者に再発行を依頼してください。",
  used: "このリンクはすでに使用されています。ログインできない場合は、管理者に再発行を依頼してください。",
  revoked: "このリンクは無効になりました。管理者に再発行を依頼してください。",
  expired: "リンクの有効期限が切れています。管理者に再発行を依頼してください。",
};

export function InviteForm() {
  const token = useFragmentToken();
  const [info, setInfo] = useState<Info | null>(null);
  const [f, setF] = useState({ verifier: "", loginId: "", password: "", confirmPassword: "", emailNotify: false });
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
    fetch("/api/auth/invitation/inspect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) })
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
      const res = await fetch("/api/auth/invitation/accept", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, ...f }) });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(j.error ?? "登録に失敗しました");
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
        <Alert variant="success"><AlertDescription>✓ 登録が完了しました。設定したログインIDとパスワードでログインしてください。</AlertDescription></Alert>
        <Button asChild className="h-12 text-base"><Link href="/login?registered=1">ログイン画面へ</Link></Button>
      </div>
    );
  }
  if (!info) return <p className="text-sm" role="status">{error ?? "確認しています…"}</p>;
  if (info.status !== "valid") {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-lg font-bold text-primary">アカウント登録</h1>
        <Alert variant="error"><AlertDescription>{STATUS_TEXT[info.status] ?? STATUS_TEXT.invalid}</AlertDescription></Alert>
        <Link href="/login" className="text-sm text-primary underline">ログイン画面へ</Link>
      </div>
    );
  }
  const kind = info.verifierKind;
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" autoComplete="on">
      <div>
        <h1 className="text-lg font-bold text-primary">アカウント登録</h1>
        <p className="mt-1 text-sm">{info.employeeName}さん、TALMOへようこそ。ログインIDとパスワードを設定してください。</p>
      </div>
      {error && <Alert variant="error" role="alert"><AlertDescription>{error}</AlertDescription></Alert>}

      {kind === "birth_date" && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="verifier">本人確認: 生年月日</Label>
          <Input id="verifier" type="date" max="9999-12-31" required className={fieldCls} value={f.verifier} onChange={(e) => setF({ ...f, verifier: e.target.value })} />
          <p className="text-xs text-muted-foreground">会社に登録されている生年月日を入力してください(5回続けて間違えるとリンクが無効になります)。</p>
        </div>
      )}
      {kind === "employee_number" && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="verifier">本人確認: 従業員番号</Label>
          <Input id="verifier" required autoCapitalize="characters" autoCorrect="off" className={fieldCls} value={f.verifier} onChange={(e) => setF({ ...f, verifier: e.target.value })} />
          <p className="text-xs text-muted-foreground">会社から伝えられた従業員番号を入力してください(5回続けて間違えるとリンクが無効になります)。</p>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="loginId">ログインID(自分で決めます)</Label>
        <Input id="loginId" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required minLength={3} maxLength={64} className={fieldCls} value={f.loginId} onChange={(e) => setF({ ...f, loginId: e.target.value })} />
        <p className="text-xs text-muted-foreground">半角の英数字と . _ - @ が使えます(3〜64文字)。</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="password">パスワード</Label>
        <Input id="password" type={show ? "text" : "password"} autoComplete="new-password" required minLength={12} className={fieldCls} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        <p className="text-xs text-muted-foreground">12文字以上。氏名・ログインIDを含むもの、よく使われるパスワード、同じ文字の繰り返しや連番は使えません。</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="confirmPassword">パスワード(確認)</Label>
        <Input id="confirmPassword" type={show ? "text" : "password"} autoComplete="new-password" required className={fieldCls} value={f.confirmPassword} onChange={(e) => setF({ ...f, confirmPassword: e.target.value })} />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="h-5 w-5" checked={show} onChange={(e) => setShow(e.target.checked)} />
        パスワードを表示する
      </label>
      {info.emailRegistered && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5 h-5 w-5" checked={f.emailNotify} onChange={(e) => setF({ ...f, emailNotify: e.target.checked })} />
          <span>シフト・給与明細などのお知らせをメールでも受け取る(あとから種類ごとに変更できます)</span>
        </label>
      )}
      <Button type="submit" disabled={busy} className="h-12 text-base">{busy ? "登録中…" : "登録する"}</Button>
    </form>
  );
}

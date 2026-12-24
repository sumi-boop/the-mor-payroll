"use client";

/**
 * メールアドレス登録の確認ページ(メールのリンク先)。
 * - リンクを開く(GET・プレビュー)だけでは何も確定しない。「登録する」ボタンのPOSTだけが確定する。
 * - 確定できるのは、申請した本人が通常のログイン(2FA完了済み)をしているブラウザだけ。別のブラウザ・未ログイン・別アカウントでは、
 *   安全な手順(同じアカウントでログインしてから、メールのリンクをもう一度開く)を案内する。トークンは保存・再送しない(ログインで失われるため、リンクを開き直す)。
 * - 応答・画面にアドレスは出さない。
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useFragmentToken } from "../fragment-token";

type View =
  | { kind: "loading" }
  | { kind: "valid" }
  | { kind: "signed_out" }
  | { kind: "restricted" } // 個人セッション(パスワードのみ)・2FA未完了など。通常のログインが要る
  | { kind: "wrong_account" }
  | { kind: "done" }
  | { kind: "ended"; status: "invalid" | "used" | "revoked" | "expired" }
  | { kind: "error"; text: string };

const ENDED_TEXT: Record<string, string> = {
  invalid: "リンクが正しくありません。メールのリンクをもう一度開くか、個人ページからもう一度登録を申請してください。",
  used: "このリンクはすでに使用されています。登録済みの場合は、個人ページで状態を確認してください。",
  revoked: "この申請は無効になりました(新しい申請があった・パスワードやアカウントの設定が変わった等)。個人ページからもう一度登録を申請してください。",
  expired: "リンクの有効期限(30分)が切れています。個人ページからもう一度登録を申請してください。",
};

async function post(path: string, token: string): Promise<{ status: number; body: { status?: string; error?: string } }> {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }), cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
  return { status: res.status, body };
}

function classify(r: { status: number; body: { status?: string; error?: string } }, onOk: (s: string) => View): View {
  if (r.status === 401) return { kind: "signed_out" };
  if (r.status === 403) return { kind: "restricted" };
  if (r.status === 200 && r.body.status) return onOk(r.body.status);
  return { kind: "error", text: r.body.error ?? "処理に失敗しました。時間をおいて、もう一度お試しください" };
}

export function ConfirmForm() {
  const token = useFragmentToken();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (token === undefined) return;
    if (token === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setView({ kind: "ended", status: "invalid" });
      return;
    }
    let alive = true;
    post("/api/auth/recovery-email/inspect", token)
      .then((r) => {
        if (!alive) return;
        setView(classify(r, (s) => (s === "valid" ? { kind: "valid" } : s === "wrong_account" ? { kind: "wrong_account" } : { kind: "ended", status: (s in ENDED_TEXT ? s : "invalid") as "invalid" | "used" | "revoked" | "expired" })));
      })
      .catch(() => alive && setView({ kind: "error", text: "通信に失敗しました。電波の良い場所でもう一度リンクを開いてください" }));
    return () => {
      alive = false;
    };
  }, [token]);

  async function confirm() {
    if (!token) return;
    setBusy(true);
    try {
      const r = await post("/api/auth/recovery-email/confirm", token);
      setView(classify(r, (s) => (s === "ok" ? { kind: "done" } : s === "wrong_account" ? { kind: "wrong_account" } : { kind: "ended", status: (s in ENDED_TEXT ? s : "invalid") as "invalid" | "used" | "revoked" | "expired" })));
    } catch {
      setView({ kind: "error", text: "通信に失敗しました。もう一度お試しください" });
    }
    setBusy(false);
  }

  async function logout() {
    setBusy(true);
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    window.location.assign("/login");
  }

  const title = <h1 className="text-lg font-bold text-primary">メールアドレスの登録</h1>;

  if (view.kind === "loading") return <p className="text-sm" role="status">確認しています…</p>;
  if (view.kind === "done") {
    return (
      <div className="flex flex-col gap-4" data-testid="confirm-done">
        {title}
        <Alert variant="success"><AlertDescription>✓ メールアドレスを登録しました。このアドレスが、連絡先とパスワード再設定の宛先の両方になりました。</AlertDescription></Alert>
        <Button asChild className="h-12 text-base"><Link href="/talmo/employee">個人ページへ戻る</Link></Button>
      </div>
    );
  }
  if (view.kind === "valid") {
    return (
      <div className="flex flex-col gap-4" data-testid="confirm-valid">
        {title}
        <p className="text-sm">申請したメールアドレスを、<span className="font-semibold">連絡先</span>と<span className="font-semibold">パスワード再設定の宛先</span>として登録します。心当たりがない場合は、何もせずにこのページを閉じてください。</p>
        <Button type="button" className="h-12 text-base" disabled={busy} onClick={() => void confirm()} data-testid="confirm-submit">{busy ? "登録しています…" : "登録する"}</Button>
      </div>
    );
  }
  if (view.kind === "signed_out") {
    return (
      <div className="flex flex-col gap-4" data-testid="confirm-signed-out">
        {title}
        <Alert variant="error"><AlertDescription>このブラウザではログインしていません。登録を申請したアカウントでログインしてから、<span className="font-semibold">メールのリンクをもう一度開いて</span>ください(リンクの有効期間は申請から30分です)。</AlertDescription></Alert>
        <Button asChild className="h-12 text-base"><Link href="/login">ログインする</Link></Button>
      </div>
    );
  }
  if (view.kind === "restricted") {
    return (
      <div className="flex flex-col gap-4" data-testid="confirm-restricted">
        {title}
        <Alert variant="error"><AlertDescription>このログインでは登録を確定できません。パスワードだけの個人用ログイン、または2段階認証が未完了のログインです。いったんログアウトし、通常のログイン(2段階認証つき)をしてから、メールのリンクをもう一度開いてください。</AlertDescription></Alert>
        <Button type="button" className="h-12 text-base" disabled={busy} onClick={() => void logout()}>ログアウトしてログインし直す</Button>
      </div>
    );
  }
  if (view.kind === "wrong_account") {
    return (
      <div className="flex flex-col gap-4" data-testid="confirm-wrong-account">
        {title}
        <Alert variant="error"><AlertDescription>このリンクは、いまログインしているアカウントの申請ではありません。登録を申請したアカウントでログインし直してから、メールのリンクをもう一度開いてください。</AlertDescription></Alert>
        <Button type="button" className="h-12 text-base" disabled={busy} onClick={() => void logout()}>ログアウトしてログインし直す</Button>
      </div>
    );
  }
  if (view.kind === "ended") {
    return (
      <div className="flex flex-col gap-4" data-testid="confirm-ended">
        {title}
        <Alert variant="error"><AlertDescription>{ENDED_TEXT[view.status]}</AlertDescription></Alert>
        <Link href="/talmo/employee" className="text-sm text-primary underline">個人ページへ</Link>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {title}
      <Alert variant="error" role="alert"><AlertDescription>{view.text}</AlertDescription></Alert>
    </div>
  );
}

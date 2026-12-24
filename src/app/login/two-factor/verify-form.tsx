"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authenticateWithPasskey } from "@/lib/auth/passkeyClient";

export function TwoFactorVerifyForm({ canRememberDevice = false, passkey = false, totp = true }: { canRememberDevice?: boolean; passkey?: boolean; totp?: boolean }) {
  const router = useRouter();
  // 登録済みのパスキーが既定。認証アプリ(TOTP)は、登録があるときだけの代替(移行・復旧)
  const [useTotp, setUseTotp] = useState(!passkey);
  // 初回は必ずオフ(共有端末で意図せず保持しない)。従業員だけに表示する
  const [remember, setRemember] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/two-factor/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(useRecovery ? { recoveryCode: value } : { code: value }), ...(canRememberDevice && remember && !useRecovery ? { rememberDevice: true } : {}) }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; method?: string; recoveryRemaining?: number };
      if (res.status === 401) {
        router.push("/login");
        return;
      }
      if (!res.ok) {
        setError(data.error ?? "確認できませんでした");
        setBusy(false);
        return;
      }
      if (data.method === "recovery") {
        // 回復コードは一回限り。残りが少ないことを、遷移の前に伝える
        setNotice(`回復コードを使用しました(残り${data.recoveryRemaining ?? 0}個)。ログイン後、「セキュリティ設定」で回復コードを再発行し、認証アプリも確認してください。`);
        setTimeout(() => { router.push("/"); router.refresh(); }, 2500);
        return;
      }
      router.push("/");
      router.refresh();
    } catch {
      setError("通信エラーが発生しました。もう一度お試しください");
      setBusy(false);
    }
  }

  async function submitPasskey() {
    setBusy(true);
    setError(null);
    const r = await authenticateWithPasskey("login");
    if (!r.ok) {
      if (r.status === 401) { router.push("/login"); return; }
      setError(r.error);
      setBusy(false);
      return;
    }
    router.push("/");
    router.refresh();
  }

  async function logout() {
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? "ログインをやり直せませんでした。もう一度お試しください");
        return;
      }
    } catch {
      setError("通信エラーが発生しました。もう一度お試しください");
      return;
    }
    router.push("/login");
    router.refresh();
  }

  if (passkey && !useTotp) {
    return (
      <div className="flex flex-col gap-4">
        {error && <Alert variant="error"><AlertDescription>{error}</AlertDescription></Alert>}
        <Button type="button" onClick={submitPasskey} disabled={busy} className="h-12" autoFocus data-testid="passkey-login">{busy ? "確認中..." : "パスキーで確認してログイン"}</Button>
        <p className="text-xs text-muted-foreground">端末の指紋・顔・PINなどで本人確認をします(パスキーの確認では、この端末の画面ロック解除と同じ操作が求められます)。</p>
        <div className="flex flex-col items-center gap-2 text-sm">
          {totp && <button type="button" className="text-primary underline" onClick={() => { setUseTotp(true); setError(null); }}>パスキーが使えない場合(認証アプリのコードを使う)</button>}
          <button type="button" className="text-muted-foreground underline" onClick={logout}>ログインをやり直す</button>
        </div>
        {!totp && <p className="text-xs text-muted-foreground">パスキーが使えない場合は、管理者に連絡してください(本人確認のうえ、2段階認証をリセットします)。</p>}
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      {error && <Alert variant="error"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && <Alert variant="success"><AlertDescription>{notice}</AlertDescription></Alert>}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="tf-code">{useRecovery ? "回復コード(10文字)" : "認証アプリの6桁のコード"}</Label>
        <Input
          id="tf-code"
          name="tf-code"
          className="h-12 text-center text-lg tracking-widest"
          inputMode={useRecovery ? "text" : "numeric"}
          autoComplete={useRecovery ? "off" : "one-time-code"}
          autoCapitalize={useRecovery ? "characters" : "off"}
          autoFocus
          spellCheck={false}
          maxLength={useRecovery ? 16 : 7}
          placeholder={useRecovery ? "XXXXX-XXXXX" : "123456"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          required
        />
        {!useRecovery && <p className="text-xs text-muted-foreground">コードは30秒ごとに変わります。同じコードは続けて使えないため、失敗したときは次のコードに変わるまでお待ちください。</p>}
      </div>
      {canRememberDevice && useRecovery && remember && (
        <p className="text-xs text-muted-foreground">回復コードではログインを保持できません。保持するには、認証アプリのコードで確認してください。</p>
      )}
      {canRememberDevice && !useRecovery && (
        <div className="rounded-md border border-border p-3">
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              name="remember-device"
              className="mt-0.5 h-5 w-5 shrink-0"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>
              <span className="font-medium">この端末でログインを保持する</span>
              <span className="mt-1 block text-xs text-muted-foreground">
                自分専用のスマホ・PCだけで選んでください。家族・店舗などの共有端末では選ばないでください。最後に使ってから30日(最長90日)で終了し、ログアウトすると解除されます。パスワードや2段階認証を変更したときも解除されます。
              </span>
            </span>
          </label>
        </div>
      )}
      <Button type="submit" disabled={busy || value.trim() === "" || notice !== null} className="h-12">{busy ? "確認中..." : "確認してログイン"}</Button>
      <div className="flex flex-col items-center gap-2 text-sm">
        <button type="button" className="text-primary underline" onClick={() => { setUseRecovery(!useRecovery); setValue(""); setError(null); }}>
          {useRecovery ? "認証アプリのコードを入力する" : "認証アプリが使えない場合(回復コードを使う)"}
        </button>
        {passkey && <button type="button" className="text-primary underline" onClick={() => { setUseTotp(false); setError(null); setUseRecovery(false); setValue(""); }}>パスキーで確認する</button>}
        <button type="button" className="text-muted-foreground underline" onClick={logout}>ログインをやり直す</button>
      </div>
      {useRecovery && <p className="text-xs text-muted-foreground">回復コードは1つにつき1回だけ使えます。使えるコードがない場合は、管理者に連絡してください(本人確認のうえ、2段階認証をリセットします)。</p>}
    </form>
  );
}

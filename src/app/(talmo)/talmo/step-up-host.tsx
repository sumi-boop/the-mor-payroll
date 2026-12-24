"use client";

/**
 * 高感度操作(給与確定・口座CSV・他人のパスワード再設定リンクの発行)の前の追加確認。
 * サーバーが step_up_required を返したときに開き、パスキー(登録があれば既定)または認証アプリのコード(回復コード)が確認できたら元の操作をやり直す。
 * コードは入力欄から送るだけで、保存・ログ出力はしない。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authenticateWithPasskey } from "@/lib/auth/passkeyClient";
import { registerStepUpPrompt } from "./kit";

export function StepUpHost() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  // 確認の方法: null=読み込み中。パスキーが登録済みで使える設定なら既定はパスキー、認証アプリは代替
  const [methods, setMethods] = useState<{ passkey: boolean; totp: boolean } | null>(null);
  const [useTotp, setUseTotp] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const finish = useCallback((ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOpen(false);
    setValue("");
    setError(null);
    setBusy(false);
    setUseRecovery(false);
    setMethods(null);
    setUseTotp(false);
  }, []);

  useEffect(() => registerStepUpPrompt(() => new Promise<boolean>((resolve) => {
    resolver.current?.(false); // 重複して開かれた場合、前の要求は取り消す
    resolver.current = resolve;
    setOpen(true);
    void (async () => {
      try {
        const res = await fetch("/api/auth/two-factor/status");
        const data = (await res.json()) as { methods?: { passkey: boolean; totp: boolean } };
        setMethods(res.ok && data.methods ? data.methods : { passkey: false, totp: true });
      } catch {
        setMethods({ passkey: false, totp: true });
      }
    })();
  })), []);

  async function submitPasskey() {
    setBusy(true);
    setError(null);
    const r = await authenticateWithPasskey("step_up");
    if (!r.ok) {
      if (r.status === 401) { finish(false); router.push("/login"); return; }
      setError(r.error);
      setBusy(false);
      return;
    }
    finish(true);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/two-factor/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(useRecovery ? { recoveryCode: value } : { code: value }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        if (res.status === 401) { finish(false); router.push("/login"); return; }
        setError(data.error ?? "確認できませんでした");
        setBusy(false);
        return;
      }
      finish(true);
    } catch {
      setError("通信エラーが発生しました。もう一度お試しください");
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) finish(false); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>追加の本人確認</DialogTitle>
          <DialogDescription>給与の確定や口座情報の出力など、重要な操作のため、{methods?.passkey && !useTotp ? "パスキーで" : "認証アプリのコードで"}本人確認をします。</DialogDescription>
        </DialogHeader>
        {methods === null ? (
          <p className="text-sm text-muted-foreground" role="status">読み込み中…</p>
        ) : methods.passkey && !useTotp ? (
          <div className="flex flex-col gap-3">
            {error && <Alert variant="error"><AlertDescription>{error}</AlertDescription></Alert>}
            <Button type="button" className="h-12" autoFocus disabled={busy} onClick={submitPasskey} data-testid="passkey-step-up">{busy ? "確認中…" : "パスキーで確認して続ける"}</Button>
            <div className="flex flex-wrap items-center gap-3">
              {methods.totp && <button type="button" className="text-sm text-primary underline" onClick={() => { setUseTotp(true); setError(null); }}>認証アプリのコードを使う</button>}
              <Button type="button" variant="outline" className="h-11" onClick={() => finish(false)}>キャンセル</Button>
            </div>
          </div>
        ) : (
        <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
          {error && <Alert variant="error"><AlertDescription>{error}</AlertDescription></Alert>}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="stepup-code">{useRecovery ? "回復コード(10文字)" : "認証アプリの6桁のコード"}</Label>
            <Input id="stepup-code" className="h-12 text-center text-lg tracking-widest" inputMode={useRecovery ? "text" : "numeric"} autoComplete="one-time-code" spellCheck={false} maxLength={useRecovery ? 16 : 7} autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
          </div>
          <button type="button" className="self-start text-sm text-primary underline" onClick={() => { setUseRecovery(!useRecovery); setValue(""); }}>
            {useRecovery ? "認証アプリのコードを使う" : "回復コードを使う"}
          </button>
          {methods?.passkey && <button type="button" className="self-start text-sm text-primary underline" onClick={() => { setUseTotp(false); setValue(""); setUseRecovery(false); setError(null); }}>パスキーで確認する</button>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="h-11" disabled={busy || value.trim() === ""}>{busy ? "確認中…" : "確認して続ける"}</Button>
            <Button type="button" variant="outline" className="h-11" onClick={() => finish(false)}>キャンセル</Button>
          </div>
        </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

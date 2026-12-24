"use client";

/**
 * 店長・給与担当のパスキー(設定画面)。登録済みの一覧・追加・削除と、追加・削除の前の本人確認(step-up)。
 * - 第二要素がまだ無い(setupRequired): パスワードを入力して最初のパスキーを登録する(これが既定の設定方法。認証アプリは下の代替)
 * - すでに第二要素がある: 追加・削除は直近の本人確認(パスキーまたは認証アプリ)が済んでいるときだけ。無ければこの画面で確認してから行う
 */
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authenticateWithPasskey, passkeySupported, registerPasskey, revokePasskey } from "@/lib/auth/passkeyClient";

type Passkey = { id: string; label: string; deviceType: string; backedUp: boolean; createdAt: string; lastUsedAt: string | null; usable: boolean };
type Status = { state: string; enabled: boolean; stepUpActive?: boolean; passkeyCapable?: boolean; webauthnAvailable?: boolean; passkeys?: Passkey[]; methods?: { passkey: boolean; totp: boolean } };

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" }) : "未使用");

export function PasskeySection({ setupRequired, homePath, onChanged }: { setupRequired: boolean; homePath: string; onChanged?: () => void }) {
  const router = useRouter();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [flow, setFlow] = useState<"idle" | "add" | "revoke">("idle");
  const [password, setPassword] = useState("");
  const [label, setLabel] = useState("");
  const [target, setTarget] = useState<Passkey | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [showTotp, setShowTotp] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/two-factor/status");
      if (res.status === 401) { router.push("/login"); return; }
      const data = (await res.json()) as Status;
      if (res.ok) setStatus(data);
    } catch {
      setError("パスキーの状況を読み込めませんでした。ページを再読み込みしてください");
    }
  }, [router]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  if (!status || !status.passkeyCapable) return null;
  const keys = status.passkeys ?? [];
  const available = status.webauthnAvailable === true;
  const hasFactor = !setupRequired; // setup_required でなければ、すでに第二要素がある
  const needStepUp = hasFactor && !status.stepUpActive;
  const reset = () => { setPassword(""); setLabel(""); setTarget(null); setTotpCode(""); setShowTotp(false); setFlow("idle"); };

  async function stepUpWithPasskey() {
    setBusy(true); setError(null);
    const r = await authenticateWithPasskey("step_up");
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    await load();
  }
  async function stepUpWithTotp(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const res = await fetch("/api/auth/two-factor/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: totpCode }) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) { setError(data.error ?? "確認できませんでした"); return; }
      setTotpCode("");
      await load();
    } catch {
      setError("通信に失敗しました。もう一度お試しください");
    } finally {
      setBusy(false);
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null); setMessage(null);
    const r = await registerPasskey(password, label);
    setBusy(false);
    if (!r.ok) { setError(r.error); if (r.status === 403 && r.code === "step_up_required") await load(); return; }
    const first = r.data.mode === "bootstrap";
    reset();
    await load();
    onChanged?.();
    if (first) { router.push(homePath); router.refresh(); return; } // 最初のパスキーでログイン完了(セッションはサーバーが更新済み)
    setMessage("パスキーを追加しました。他の端末のログインは解除されました(この端末は引き続き使えます)。");
  }

  async function remove(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    setBusy(true); setError(null); setMessage(null);
    const r = await revokePasskey(target.id, password);
    setBusy(false);
    if (!r.ok) { setError(r.error); if (r.code === "step_up_required") await load(); return; }
    reset();
    await load();
    onChanged?.();
    setMessage("パスキーを削除しました。他の端末のログインは解除されました(この端末は引き続き使えます)。");
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4" aria-labelledby="pk-title" data-testid="passkey-section">
      <h2 id="pk-title" className="text-base font-bold">パスキー{setupRequired ? "(おすすめ)" : ""}</h2>
      <p className="text-sm text-muted-foreground">
        パスキーは、この端末(または保存先のパスワード管理・セキュリティキー)の指紋・顔・PINで本人確認する方法です。コードの入力が要らず、偽サイトには使えません。登録するとログインと重要な操作の確認の既定になります。
      </p>
      {!available && <Alert variant="warn"><AlertDescription>パスキーは現在利用できません(サーバーの設定が未完了です)。管理者に連絡してください。{setupRequired && "下の認証アプリで設定することもできます。"}</AlertDescription></Alert>}
      {available && !passkeySupported() && <Alert variant="warn"><AlertDescription>このブラウザはパスキーに対応していません。対応ブラウザで開くか、認証アプリを使ってください。</AlertDescription></Alert>}
      {error && <Alert variant="error"><AlertDescription>{error}</AlertDescription></Alert>}
      {message && <Alert variant="success"><AlertDescription>{message}</AlertDescription></Alert>}

      {keys.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label="登録済みのパスキー">
          {keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm">
              <span>
                <span className="font-medium">{k.label}</span>
                <span className="ml-2 text-xs text-muted-foreground">登録 {fmt(k.createdAt)} / 最終使用 {fmt(k.lastUsedAt)}{k.backedUp ? " / 同期あり" : ""}{!k.usable ? " / 現在の設定では使えません" : ""}</span>
              </span>
              <Button type="button" variant="outline" size="sm" disabled={busy || needStepUp} onClick={() => { setTarget(k); setFlow("revoke"); setError(null); setMessage(null); }}>削除</Button>
            </li>
          ))}
        </ul>
      )}
      {keys.length === 1 && !setupRequired && <p className="text-xs text-warn-text">パスキーが1つだけです。端末の紛失に備えて、別の端末のパスキーも登録してください。</p>}

      {needStepUp && flow === "idle" && (
        <div className="flex flex-col gap-2 rounded-md border border-border p-3">
          <p className="text-sm">パスキーの追加・削除の前に、本人確認をしてください。</p>
          {status.methods?.passkey && <Button type="button" className="h-11" disabled={busy} onClick={stepUpWithPasskey}>{busy ? "確認中…" : "パスキーで本人確認する"}</Button>}
          {status.methods?.totp && !showTotp && <button type="button" className="self-start text-sm text-primary underline" onClick={() => setShowTotp(true)}>認証アプリのコードで本人確認する</button>}
          {showTotp && (
            <form onSubmit={stepUpWithTotp} className="flex flex-wrap items-end gap-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="pk-totp">認証アプリの6桁のコード</Label>
                <Input id="pk-totp" className="h-11 w-40 text-center tracking-widest" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={totpCode} onChange={(e) => setTotpCode(e.target.value)} />
              </div>
              <Button type="submit" className="h-11" disabled={busy || !totpCode.trim()}>確認</Button>
            </form>
          )}
        </div>
      )}

      {flow === "add" && (
        <form onSubmit={add} className="flex flex-col gap-3 rounded-md border border-border p-3">
          <p className="text-sm text-muted-foreground">本人確認のため、パスワードを入力してください。続けて、ブラウザの案内に従って指紋・顔・PINなどで確認します。</p>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pk-password">パスワード</Label>
            <Input id="pk-password" type="password" className="h-12 text-base" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pk-label">名前(任意。例: 事務所のPC)</Label>
            <Input id="pk-label" className="h-12 text-base" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="h-11" disabled={busy || !password}>{busy ? "登録中…" : "パスキーを登録する"}</Button>
            {!setupRequired && <Button type="button" variant="outline" className="h-11" onClick={reset}>やめる</Button>}
          </div>
        </form>
      )}

      {flow === "revoke" && target && (
        <form onSubmit={remove} className="flex flex-col gap-3 rounded-md border border-border p-3">
          <Alert variant="warn"><AlertTitle>パスキー「{target.label}」を削除します</AlertTitle><AlertDescription>削除したパスキーではログインできなくなります。最後の2段階認証は削除できません。</AlertDescription></Alert>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pk-rm-password">パスワード</Label>
            <Input id="pk-rm-password" type="password" className="h-12 text-base" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="destructive" className="h-11" disabled={busy || !password}>{busy ? "処理中…" : "削除する"}</Button>
            <Button type="button" variant="outline" className="h-11" onClick={reset}>やめる</Button>
          </div>
        </form>
      )}

      {flow === "idle" && available && passkeySupported() && !needStepUp && keys.length < 10 && (
        <Button type="button" className="h-12" data-testid="passkey-add" onClick={() => { setFlow("add"); setError(null); setMessage(null); }}>
          {keys.length === 0 ? "パスキーを設定する" : "パスキーを追加する"}
        </Button>
      )}
    </section>
  );
}

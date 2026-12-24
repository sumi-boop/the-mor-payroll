"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { QrCode } from "./qr-code";
import { PasskeySection } from "./passkey-section";

type Status = { state: string; enabled: boolean; required: boolean; pending: boolean; recoveryRemaining: number; enabledAt: string | null; lockedUntil: string | null; stepUpActive?: boolean };
type Post<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

async function post<T = Record<string, unknown>>(path: string, body: unknown): Promise<Post<T>> {
  try {
    const res = await fetch(`/api/auth/two-factor/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) return { ok: false, error: data.error ?? "処理に失敗しました", status: res.status };
    return { ok: true, data };
  } catch {
    return { ok: false, error: "通信に失敗しました。もう一度お試しください", status: 0 };
  }
}

/** 第二要素の入力(認証アプリのコード / 回復コードの切り替え) */
function SecondFactorInput({ value, onChange, useRecovery, setUseRecovery, idPrefix }: {
  value: string; onChange: (v: string) => void; useRecovery: boolean; setUseRecovery: (b: boolean) => void; idPrefix: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={`${idPrefix}-code`}>{useRecovery ? "回復コード(10文字)" : "現在の認証アプリの6桁のコード"}</Label>
      <Input
        id={`${idPrefix}-code`}
        className="h-12 text-base"
        inputMode={useRecovery ? "text" : "numeric"}
        autoComplete="off"
        spellCheck={false}
        maxLength={useRecovery ? 16 : 7}
        placeholder={useRecovery ? "XXXXX-XXXXX" : "123456"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required
      />
      <button type="button" className="self-start text-sm text-primary underline" onClick={() => { setUseRecovery(!useRecovery); onChange(""); }}>
        {useRecovery ? "認証アプリのコードを使う" : "認証アプリが使えない(回復コードを使う)"}
      </button>
    </div>
  );
}

function RecoveryCodes({ codes, onDone, doneLabel }: { codes: string[]; onDone: () => void; doneLabel: string }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = codes.join("\n");
  function download() {
    const blob = new Blob([`TALMO 回復コード\n(1つにつき1回だけ使えます。安全な場所に保管してください)\n\n${text}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "talmo-recovery-codes.txt";
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <section className="rounded-lg border border-warn-field-border bg-warn-field p-4 text-warn-text" aria-labelledby="rc-title">
      <h2 id="rc-title" className="text-base font-bold">回復コードを保管してください</h2>
      <p className="mt-1 text-sm">
        スマートフォンの紛失や機種変更で認証アプリが使えなくなったときに、ログインするためのコードです。<strong>この画面にコードが表示されるのは今回だけ</strong>で、あとから見ることはできません。
      </p>
      <ul className="mt-3 grid grid-cols-1 gap-1 font-mono text-base sm:grid-cols-2" aria-label="回復コード一覧">
        {codes.map((c) => (<li key={c} className="rounded bg-card px-3 py-1.5 text-foreground">{c}</li>))}
      </ul>
      <ul className="mt-3 list-disc pl-5 text-sm">
        <li>1つのコードは1回だけ使えます(使うと無効になります)。</li>
        <li>パスワード管理アプリや、鍵のかかる場所に保管してください。メール・チャット・共有フォルダには置かないでください。</li>
        <li>他の人に教えないでください。TALMOの担当者が尋ねることもありません。</li>
      </ul>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); } catch { setCopied(false); } }}>
          {copied ? "コピーしました" : "コピーする"}
        </Button>
        <Button type="button" variant="outline" onClick={download}>ファイルに保存</Button>
      </div>
      <label className="mt-4 flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1 h-4 w-4" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        <span>回復コードを安全な場所に保管しました</span>
      </label>
      <Button type="button" className="mt-3 h-11 w-full sm:w-auto" disabled={!saved} onClick={onDone}>{doneLabel}</Button>
    </section>
  );
}

type Flow = "idle" | "password" | "scan" | "codes";

export function TwoFactorManager({ required, setupRequired, homePath }: { required: boolean; setupRequired: boolean; homePath: string }) {
  const router = useRouter();
  const [status, setStatus] = useState<Status | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [flow, setFlow] = useState<Flow>("idle");
  const [isReset, setIsReset] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [confirmCode, setConfirmCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [manage, setManage] = useState<null | "regenerate" | "revoke" | "disable">(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/two-factor/status");
      if (res.status === 401) { router.push("/login"); return; }
      const data = (await res.json()) as Status;
      if (!res.ok) throw new Error("status");
      setStatus(data);
    } catch {
      setLoadError("設定状況を読み込めませんでした。ページを再読み込みしてください");
    }
  }, [router]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  const secondFactorBody = () => (useRecovery ? { recoveryCode: factor } : { code: factor });
  const resetInputs = () => { setPassword(""); setFactor(""); setUseRecovery(false); setConfirmCode(""); };

  async function startSetup(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    const r = await post<{ secret: string; otpauthUri: string; reset: boolean }>("setup/start", { password, ...(status?.enabled ? secondFactorBody() : {}) });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setSetup({ secret: r.data.secret, otpauthUri: r.data.otpauthUri });
    setIsReset(r.data.reset);
    setPassword(""); setFactor("");
    setFlow("scan");
  }

  async function confirm(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    const r = await post<{ recoveryCodes: string[] }>("setup/confirm", { code: confirmCode });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      if (/最初からやり直/.test(r.error)) { setSetup(null); setFlow("idle"); }
      return;
    }
    setSetup(null); // 秘密を画面から消す
    setCodes(r.data.recoveryCodes);
    setConfirmCode("");
    setFlow("codes");
    await load();
  }

  async function manageSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!manage) return;
    setBusy(true); setError(null);
    const path = manage === "regenerate" ? "recovery/regenerate" : manage === "revoke" ? "recovery/revoke" : "disable";
    const r = await post<{ recoveryCodes?: string[]; revoked?: number }>(path, { password, ...secondFactorBody() });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    resetInputs();
    if (manage === "regenerate" && r.data.recoveryCodes) {
      setCodes(r.data.recoveryCodes);
      setFlow("codes");
    } else {
      setMessage(manage === "revoke" ? `未使用の回復コードを${r.data.revoked ?? 0}個すべて無効にしました。必要な場合は新しい回復コードを発行してください。` : "2段階認証を無効にしました。");
    }
    setManage(null);
    await load();
  }

  const finishCodes = () => {
    setCodes(null); setFlow("idle");
    if (setupRequired) { router.push(homePath); router.refresh(); }
  };

  if (loadError) return <Alert variant="error"><AlertDescription>{loadError}</AlertDescription></Alert>;
  if (!status) return <p className="text-sm text-muted-foreground" role="status">読み込み中…</p>;

  const reasonText = required
    ? "店長・給与担当は、従業員の給与や振込口座などの重要な情報を扱うため、2段階認証が必須です。パスワードが漏れても、パスキーや認証アプリを持つ本人以外は操作できないようにします。パスキーの利用をおすすめします。"
    : "2段階認証は任意です。設定すると、パスワードに加えて認証アプリのコードが必要になり、アカウントをより安全に守れます。";

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-xl font-bold text-primary">2段階認証</h1>
        <p className="mt-1 text-sm text-muted-foreground">{reasonText}</p>
      </div>

      {setupRequired && flow !== "codes" && (
        <Alert variant="warn">
          <AlertTitle>2段階認証の設定が必要です</AlertTitle>
          <AlertDescription>設定が完了するまで、他の画面は利用できません。下の「パスキー」で設定するか、スマートフォンに認証アプリ(Google Authenticator・Microsoft Authenticator など)を用意してください。</AlertDescription>
        </Alert>
      )}
      {error && <Alert variant="error"><AlertDescription>{error}</AlertDescription></Alert>}
      {message && <Alert variant="success"><AlertDescription>{message}</AlertDescription></Alert>}

      {required && <PasskeySection setupRequired={setupRequired} homePath={homePath} onChanged={() => { void load(); }} />}

      <section className="rounded-lg border border-border bg-card p-4" aria-labelledby="tf-status">
        <h2 id="tf-status" className="text-base font-bold">現在の状況</h2>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">認証アプリ</dt>
          <dd><span className={status.enabled ? "font-semibold text-primary" : "font-semibold text-warn-text"}>{status.enabled ? "✓ 有効" : "未設定"}</span>{required ? "(2段階認証は必須。パスキーでも可)" : "(任意)"}</dd>
          {status.enabled && (<>
            <dt className="text-muted-foreground">回復コード</dt>
            <dd>未使用 {status.recoveryRemaining} 個{status.recoveryRemaining <= 2 && <span className="ml-1 text-warn-text">(残りが少なくなっています。再発行してください)</span>}</dd>
          </>)}
          {status.lockedUntil && (<><dt className="text-muted-foreground">確認の制限</dt><dd className="text-error-text">失敗が続いたため、しばらく確認できません</dd></>)}
        </dl>
      </section>

      {flow === "codes" && codes && <RecoveryCodes codes={codes} onDone={finishCodes} doneLabel={setupRequired ? "保管しました。TALMOを使い始める" : "閉じる"} />}

      {flow === "scan" && setup && (
        <form onSubmit={confirm} className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4" aria-labelledby="scan-title">
          <h2 id="scan-title" className="text-base font-bold">{isReset ? "新しい認証アプリを登録" : "認証アプリに登録"}</h2>
          <ol className="list-decimal pl-5 text-sm">
            <li>認証アプリで「QRコードをスキャン」を選び、下のQRコードを読み取ります。</li>
            <li>アプリに表示される6桁のコードを入力し、「確認して有効にする」を押します。</li>
          </ol>
          <div className="flex flex-col items-center gap-2">
            <QrCode value={setup.otpauthUri} label="2段階認証の登録用QRコード" />
            <details className="w-full text-sm">
              <summary className="cursor-pointer text-primary">QRコードを読み取れない場合(手入力)</summary>
              <p className="mt-2 text-muted-foreground">認証アプリで「セットアップキーを入力」を選び、次のキーを入力してください(時間ベース・6桁)。</p>
              <p className="mt-1 select-all break-all rounded bg-input-field px-3 py-2 font-mono text-base" aria-label="セットアップキー">{setup.secret.match(/.{1,4}/g)?.join(" ")}</p>
            </details>
            <p className="text-xs text-muted-foreground">このQRコードとキーは今回だけ表示されます。他の人に見せたり、画面を撮影して共有したりしないでください。</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="tf-confirm">認証アプリに表示されている6桁のコード</Label>
            <Input id="tf-confirm" className="h-12 text-center text-lg tracking-widest" inputMode="numeric" autoComplete="one-time-code" maxLength={7} placeholder="123456" value={confirmCode} onChange={(e) => setConfirmCode(e.target.value)} required />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="h-11" disabled={busy || confirmCode.trim() === ""}>{busy ? "確認中…" : "確認して有効にする"}</Button>
            <Button type="button" variant="outline" className="h-11" onClick={() => { setSetup(null); setFlow("idle"); setConfirmCode(""); setError(null); }}>やめる</Button>
          </div>
        </form>
      )}

      {flow === "password" && (
        <form onSubmit={startSetup} className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4" aria-labelledby="pw-title">
          <h2 id="pw-title" className="text-base font-bold">{status.enabled ? "認証アプリを再設定する" : "2段階認証を設定する"}</h2>
          <p className="text-sm text-muted-foreground">本人確認のため、パスワードを入力してください。{status.enabled && "再設定では、現在の認証アプリのコード(または回復コード)も必要です。"}</p>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="tf-password">パスワード</Label>
            <Input id="tf-password" type="password" className="h-12 text-base" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </div>
          {status.enabled && <SecondFactorInput idPrefix="start" value={factor} onChange={setFactor} useRecovery={useRecovery} setUseRecovery={setUseRecovery} />}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="h-11" disabled={busy || !password || (status.enabled && !factor)}>{busy ? "確認中…" : "次へ(QRコードを表示)"}</Button>
            {!setupRequired && <Button type="button" variant="outline" className="h-11" onClick={() => { setFlow("idle"); resetInputs(); setError(null); }}>やめる</Button>}
          </div>
        </form>
      )}

      {flow === "idle" && !status.enabled && (
        <Button className="h-12" onClick={() => { setFlow("password"); setError(null); setMessage(null); }}>2段階認証を設定する</Button>
      )}

      {flow === "idle" && status.enabled && (
        <section className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4" aria-labelledby="tf-manage">
          <h2 id="tf-manage" className="text-base font-bold">設定の変更</h2>
          {manage === null ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <Button variant="outline" className="h-11" onClick={() => { setFlow("password"); setError(null); setMessage(null); }}>認証アプリを再設定する</Button>
              <Button variant="outline" className="h-11" onClick={() => { setManage("regenerate"); setError(null); setMessage(null); }}>回復コードを再発行する</Button>
              <Button variant="outline" className="h-11" onClick={() => { setManage("revoke"); setError(null); setMessage(null); }}>回復コードをすべて無効にする</Button>
              {!required && <Button variant="destructive" className="h-11" onClick={() => { setManage("disable"); setError(null); setMessage(null); }}>2段階認証を無効にする</Button>}
            </div>
          ) : (
            <form onSubmit={manageSubmit} className="flex flex-col gap-4">
              <p className="text-sm">
                {manage === "regenerate" && "新しい回復コードを発行します。これまでの未使用の回復コードはすべて使えなくなります。"}
                {manage === "revoke" && "未使用の回復コードをすべて無効にします(新しいコードは発行されません)。回復コードを紛失・漏えいした可能性があるときに行います。"}
                {manage === "disable" && "2段階認証を無効にします。パスワードだけでログインできる状態になり、安全性が下がります。"}
              </p>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mg-password">パスワード</Label>
                <Input id="mg-password" type="password" className="h-12 text-base" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </div>
              <SecondFactorInput idPrefix="mg" value={factor} onChange={setFactor} useRecovery={useRecovery} setUseRecovery={setUseRecovery} />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" className="h-11" variant={manage === "disable" ? "destructive" : "default"} disabled={busy || !password || !factor}>{busy ? "処理中…" : "実行する"}</Button>
                <Button type="button" variant="outline" className="h-11" onClick={() => { setManage(null); resetInputs(); setError(null); }}>やめる</Button>
              </div>
            </form>
          )}
          <p className="text-xs text-muted-foreground">これらの操作の後は、他の端末のログインは自動的に解除されます(この端末は引き続き使えます)。</p>
        </section>
      )}

      {!setupRequired && flow !== "codes" && (
        <p className="text-sm"><Link href={homePath} className="text-primary underline">← メニューへ戻る</Link></p>
      )}
      {setupRequired && flow !== "codes" && (
        <p className="text-sm text-muted-foreground">うまく設定できない場合は、管理者に連絡してください。</p>
      )}
    </div>
  );
}

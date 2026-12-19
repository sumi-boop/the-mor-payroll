"use client";

/** TALMO画面の共通部品: API呼び出し、処理状態の文字表示、フォーム部品 */
import { useCallback, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

// 高感度操作(給与確定・口座CSVなど)は、サーバーが step_up_required を返す。画面の追加確認ダイアログ(StepUpHost)を開き、
// 認証アプリのコードが確認できたら、同じ要求を一度だけやり直す。ダイアログが無い画面では、そのままエラーとして扱う。
let stepUpPrompt: (() => Promise<boolean>) | null = null;
export function registerStepUpPrompt(fn: () => Promise<boolean>) {
  stepUpPrompt = fn;
  return () => { if (stepUpPrompt === fn) stepUpPrompt = null; };
}

export async function fetchWithStepUp(input: string, init?: RequestInit): Promise<Response> {
  let res = await fetch(input, init);
  if (res.status === 403 && stepUpPrompt) {
    const body = (await res.clone().json().catch(() => null)) as { code?: string } | null;
    if (body?.code === "step_up_required" && (await stepUpPrompt())) res = await fetch(input, init);
  }
  return res;
}

/** ファイル(CSV等)を、step-up付きで取得して保存する。<a href> のGETだと追加確認ができないため、この関数を使う */
export async function downloadWithStepUp(path: string, fallbackName: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetchWithStepUp(`/api/talmo/${path}`);
    if (!res.ok) return { ok: false, error: ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "ダウンロードに失敗しました" };
    const blob = await res.blob();
    const name = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name ? decodeURIComponent(name) : fallbackName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return { ok: true };
  } catch {
    return { ok: false, error: "通信に失敗しました" };
  }
}

export type ApiOutcome<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

export async function api<T = unknown>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<ApiOutcome<T>> {
  try {
    const res = await fetchWithStepUp(`/api/talmo/${path}`, {
      method: init?.method ?? "GET",
      headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: (data as { error?: string }).error ?? "処理に失敗しました", status: res.status };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, error: "通信に失敗しました。電波の良い場所で再度お試しください", status: 0 };
  }
}

export type Phase = "idle" | "unsaved" | "saving" | "saved" | "error";

/** 操作の状態(未保存/処理中/保存済み/失敗)を文字で出す。色だけに頼らない */
export function useAction() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState("");
  const markUnsaved = useCallback(() => {
    setPhase("unsaved");
    setMessage("未保存の変更があります");
  }, []);
  const run = useCallback(async <T,>(fn: () => Promise<ApiOutcome<T>>, okText = "保存済み"): Promise<ApiOutcome<T>> => {
    setPhase("saving");
    setMessage("処理中…");
    const r = await fn();
    if (r.ok) {
      setPhase("saved");
      setMessage(okText);
    } else {
      setPhase("error");
      setMessage(`失敗: ${r.error}`);
    }
    return r;
  }, []);
  return { phase, message, run, markUnsaved, setPhase, setMessage };
}

const PHASE_STYLE: Record<Phase, string> = {
  idle: "hidden",
  unsaved: "border-warn-field-border bg-warn-field text-warn-text",
  saving: "border-border bg-card text-foreground",
  saved: "border-result-field-border bg-result-field text-foreground",
  error: "border-error-field-border bg-error-field text-error-text",
};
const PHASE_MARK: Record<Phase, string> = { idle: "", unsaved: "● ", saving: "◌ ", saved: "✓ ", error: "✕ " };

export function StatusLine({ phase, message }: { phase: Phase; message: string }) {
  return (
    <p role={phase === "error" ? "alert" : "status"} aria-live="polite" className={cn("mt-2 rounded-md border px-3 py-2 text-sm", PHASE_STYLE[phase])}>
      {phase !== "idle" && (
        <>
          <span aria-hidden="true">{PHASE_MARK[phase]}</span>
          {message}
        </>
      )}
    </p>
  );
}

export const selectCls =
  "flex h-10 w-full rounded-md border border-input-field-border bg-input-field px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
export const textareaCls =
  "flex min-h-20 w-full rounded-md border border-input-field-border bg-input-field px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function Field({ label, htmlFor, children, className }: { label: string; htmlFor: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <label htmlFor={htmlFor} className="text-sm font-medium">{label}</label>
      {children}
    </div>
  );
}

export function Section({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("border-t border-talmo-divider pt-5 first:border-t-0 first:pt-0", className)}>
      <h2 className="mb-4 text-lg leading-snug font-bold">{title}</h2>
      {children}
    </section>
  );
}

export const tabTriggerClass = "-mb-px min-h-11 border-b-2 border-transparent px-1 py-2 text-sm font-medium hover:text-primary data-[state=active]:border-primary data-[state=active]:font-bold data-[state=active]:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function TabShell({ tabs, defaultValue }: { tabs: { value: string; label: string; content: React.ReactNode }[]; defaultValue?: string }) {
  return (
    <Tabs.Root defaultValue={defaultValue ?? tabs[0].value} className="flex flex-col gap-6">
      <Tabs.List aria-label="機能の切り替え" className="flex flex-wrap gap-x-6 border-b border-talmo-divider">
        {tabs.map((t) => (
          <Tabs.Trigger
            key={t.value}
            value={t.value}
            className={tabTriggerClass}
          >
            {t.label}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {tabs.map((t) => (
        <Tabs.Content key={t.value} value={t.value} className="flex flex-col gap-3 focus-visible:outline-none">
          {t.content}
        </Tabs.Content>
      ))}
    </Tabs.Root>
  );
}

export function StateBadge({ kind, children }: { kind: "ok" | "warn" | "error" | "info" | "done"; children: React.ReactNode }) {
  const v = kind === "ok" ? "success" : kind === "warn" ? "warn" : kind === "error" ? "error" : kind === "done" ? "default" : "secondary";
  return <Badge variant={v}>{children}</Badge>;
}

export const yen = (n: number) => `${n < 0 ? "-" : ""}${Math.abs(n).toLocaleString("ja-JP")}円`;
const JST = { timeZone: "Asia/Tokyo" } as const;
export const hhmm = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString("ja-JP", { ...JST, hour: "2-digit", minute: "2-digit", hour12: false }) : "--:--");
export const jstDay = (iso: string) => new Date(iso).toLocaleDateString("sv-SE", JST);
export const wd = (date: string) => ["日", "月", "火", "水", "木", "金", "土"][new Date(`${date}T00:00:00Z`).getUTCDay()];
export const dayLabel = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}(${wd(date)})`;
export const minutesLabel = (m: number) => `${Math.floor(m / 60)}時間${String(m % 60).padStart(2, "0")}分`;
export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}
export function todayJst(): string {
  return new Date().toLocaleDateString("sv-SE", JST);
}

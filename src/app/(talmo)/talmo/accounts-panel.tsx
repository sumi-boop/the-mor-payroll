"use client";

/** アカウント招待・パスワード再発行(給与担当=全従業員 / 店長=担当店舗の従業員)。リンクは発行した直後に1度だけ表示する */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Field, Section, StateBadge, StatusLine, api, selectCls, useAction } from "./kit";

type Candidate = { id: string; name: string; employeeNumber: string | null };
type Invitation = {
  id: string; employeeId: string; employeeName: string; employeeNumber: string | null; role: string;
  status: "unsent" | "sent" | "expired" | "used" | "revoked"; detail: string; emailRegistered: boolean; createdAt: string; expiresAt: string;
};
type Account = {
  id: string; name: string; loginId: string; role: string; isActive: boolean; employeeNumber: string | null;
  reset: { status: string; detail: string; expiresAt: string } | null;
};
type Issued = { kind: "invite" | "reset"; who: string; linkPath: string; emailQueued: boolean; emailNote: string | null; note: string };

const STATUS_LABEL: Record<Invitation["status"], string> = { unsent: "未送信", sent: "送信済", expired: "期限切れ", used: "使用済", revoked: "取消" };
const STATUS_KIND: Record<Invitation["status"], "ok" | "warn" | "error" | "info" | "done"> = { unsent: "warn", sent: "info", expired: "error", used: "ok", revoked: "done" };
const ROLE_LABEL: Record<string, string> = { employee: "従業員", manager: "店長", payroll: "給与担当" };
const dt = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function AccountsPanel({ isPayroll }: { isPayroll: boolean }) {
  const [issued, setIssued] = useState<Issued | null>(null);
  return (
    <div className="flex flex-col gap-6">
      <IssuedLink issued={issued} onClose={() => setIssued(null)} />
      <InvitationSection isPayroll={isPayroll} onIssued={setIssued} />
      <ResetSection onIssued={setIssued} />
    </div>
  );
}

function IssuedLink({ issued, onClose }: { issued: Issued | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  if (!issued) return null;
  const url = `${window.location.origin}${issued.linkPath}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      const el = document.getElementById("issued-link") as HTMLInputElement | null;
      el?.select();
      setCopied(false);
    }
  }
  return (
    <section className="rounded-md border-2 border-accent p-3" aria-live="polite">
      <h2 className="text-base font-bold text-primary">{issued.kind === "invite" ? "招待リンクを発行しました" : "パスワード再設定リンクを発行しました"}({issued.who})</h2>
      <p className="mt-1 text-sm text-warn-text">このリンクは今だけ表示されます(画面を閉じると二度と表示できません。必要なら再発行してください)。{issued.note}</p>
      {issued.emailQueued ? <p className="mt-1 text-sm">✓ メールの送信を依頼しました(状態は下の一覧で確認できます)。</p> : <p className="mt-1 text-sm">メールは送られません。リンクをコピーして本人へ直接お伝えください。</p>}
      {issued.emailNote && <p className="mt-1 text-sm text-warn-text">{issued.emailNote}</p>}
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <Input id="issued-link" readOnly value={url} onFocus={(e) => e.currentTarget.select()} aria-label="発行したリンク" />
        <Button onClick={copy} className="h-10 shrink-0">{copied ? "✓ コピーしました" : "リンクをコピー"}</Button>
        <Button variant="outline" onClick={onClose} className="h-10 shrink-0">閉じる</Button>
      </div>
    </section>
  );
}

function InvitationSection({ isPayroll, onIssued }: { isPayroll: boolean; onIssued: (i: Issued) => void }) {
  const [cands, setCands] = useState<Candidate[] | null>(null);
  const [list, setList] = useState<Invitation[] | null>(null);
  const [f, setF] = useState({ employeeId: "", role: "employee", email: "" });
  const act = useAction();
  const load = useCallback(async () => {
    const [c, l] = [await api<Candidate[]>("accounts/candidates"), await api<Invitation[]>("accounts/invitations")];
    if (c.ok) {
      setCands(c.data);
      setF((cur) => ({ ...cur, employeeId: c.data.some((x) => x.id === cur.employeeId) ? cur.employeeId : c.data[0]?.id ?? "" }));
    }
    if (l.ok) setList(l.data);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  type IssueRes = { id: string; linkPath: string; emailQueued: boolean; emailNote: string | null };
  async function create(e: React.FormEvent) {
    e.preventDefault();
    const who = cands?.find((c) => c.id === f.employeeId)?.name ?? "";
    const r = await act.run(() => api<IssueRes>("accounts/invitations", { method: "POST", body: { employeeId: f.employeeId, role: f.role, email: f.email.trim() || null } }), "招待を作成しました");
    if (r.ok) {
      onIssued({ kind: "invite", who, linkPath: r.data.linkPath, emailQueued: r.data.emailQueued, emailNote: r.data.emailNote, note: "有効期間は48時間です。" });
      setF((cur) => ({ ...cur, email: "" }));
      await load();
    }
  }
  async function reissue(inv: Invitation) {
    const r = await act.run(() => api<IssueRes>("accounts/invitations/reissue", { method: "POST", body: { id: inv.id } }), "招待を再発行しました(以前のリンクは無効になりました)");
    if (r.ok) {
      onIssued({ kind: "invite", who: inv.employeeName, linkPath: r.data.linkPath, emailQueued: r.data.emailQueued, emailNote: r.data.emailNote, note: "有効期間は48時間です。以前のリンクは使えなくなりました。" });
      await load();
    }
  }
  async function revoke(inv: Invitation) {
    if (!window.confirm(`${inv.employeeName}さんの招待を取り消しますか?`)) return;
    const r = await act.run(() => api("accounts/invitations/revoke", { method: "POST", body: { id: inv.id } }), "招待を取り消しました");
    if (r.ok) await load();
  }

  return (
    <Section title="従業員の招待">
      <form onSubmit={create} className="grid items-end gap-3 sm:grid-cols-4">
        <Field label="従業員(未登録の在籍者)" htmlFor="inv-emp" className="sm:col-span-2">
          <select id="inv-emp" className={selectCls} value={f.employeeId} onChange={(e) => setF({ ...f, employeeId: e.target.value })} disabled={!cands?.length}>
            {cands?.length ? cands.map((c) => <option key={c.id} value={c.id}>{c.employeeNumber ? `${c.employeeNumber} ` : ""}{c.name}</option>) : <option value="">招待できる従業員がいません</option>}
          </select>
        </Field>
        {isPayroll ? (
          <Field label="役割" htmlFor="inv-role">
            <select id="inv-role" className={selectCls} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
              <option value="employee">従業員</option>
              <option value="manager">店長</option>
            </select>
          </Field>
        ) : <div />}
        <Field label="メールアドレス(任意)" htmlFor="inv-email" className="sm:col-span-3">
          <Input id="inv-email" type="email" inputMode="email" autoComplete="off" placeholder="例: taro@example.com" value={f.email} onChange={(e) => { setF({ ...f, email: e.target.value }); act.markUnsaved(); }} />
        </Field>
        <Button type="submit" className="h-10" disabled={!f.employeeId || act.phase === "saving"}>招待リンクを発行</Button>
      </form>
      <p className="mt-2 text-xs text-muted-foreground">メールアドレスを入れると招待メールを送ります(送信が未設定の間は送られず、リンクのコピーで共有します)。入れない場合は、発行されたリンクをコピーして本人へ伝えてください。</p>
      <StatusLine phase={act.phase} message={act.message} />

      <h3 className="mt-5 text-sm font-bold">招待の状況</h3>
      {!list ? <p className="text-sm">読み込み中…</p> : list.length === 0 ? <p className="text-sm text-muted-foreground">招待はまだありません</p> : (
        <ul className="mt-2 flex flex-col gap-2">
          {list.map((i) => (
            <li key={i.id} className="rounded-md border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{i.employeeName}</span>
                <span className="text-xs text-muted-foreground">{i.employeeNumber ?? ""} {ROLE_LABEL[i.role] ?? i.role}</span>
                <StateBadge kind={STATUS_KIND[i.status]}>{STATUS_LABEL[i.status]}</StateBadge>
                <span className="ml-auto text-xs text-muted-foreground">発行 {dt(i.createdAt)} / 期限 {dt(i.expiresAt)}</span>
              </div>
              <p className="mt-1 text-sm">{i.detail}</p>
              {(i.status === "unsent" || i.status === "sent" || i.status === "expired" || i.status === "revoked") && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" onClick={() => reissue(i)} disabled={act.phase === "saving"}>再送・リンクを再発行</Button>
                  {(i.status === "unsent" || i.status === "sent") && <Button variant="outline" size="sm" onClick={() => revoke(i)} disabled={act.phase === "saving"}>取消</Button>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function ResetSection({ onIssued }: { onIssued: (i: Issued) => void }) {
  const [list, setList] = useState<Account[] | null>(null);
  const [q, setQ] = useState("");
  const act = useAction();
  const load = useCallback(async () => {
    const r = await api<Account[]>("accounts/users");
    if (r.ok) setList(r.data);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function issue(a: Account) {
    type Res = { linkPath: string; emailQueued: boolean; emailNote: string | null; expiresInMinutes: number };
    const r = await act.run(() => api<Res>("accounts/password-resets", { method: "POST", body: { userId: a.id } }), "再設定リンクを発行しました(以前のリンクは無効になりました)");
    if (r.ok) {
      onIssued({ kind: "reset", who: a.name, linkPath: r.data.linkPath, emailQueued: r.data.emailQueued, emailNote: r.data.emailNote, note: `有効期間は${r.data.expiresInMinutes}分です。` });
      await load();
    }
  }
  async function revoke(a: Account) {
    const r = await act.run(() => api("accounts/password-resets/revoke", { method: "POST", body: { userId: a.id } }), "再設定リンクを取り消しました");
    if (r.ok) await load();
  }

  const shown = list?.filter((a) => !q || a.name.includes(q) || a.loginId.includes(q) || (a.employeeNumber ?? "").includes(q));
  return (
    <Section title="パスワード再発行">
      <p className="text-sm">本人が忘れたときに、再設定リンクを発行します(パスワードそのものは誰にも分かりません)。リンクは30分間・1回だけ使えます。使うと、その人のログインは全端末で解除されます。</p>
      <div className="mt-3 max-w-sm">
        <Field label="氏名・ログインID・従業員番号で絞り込み" htmlFor="acc-q"><Input id="acc-q" value={q} onChange={(e) => setQ(e.target.value)} /></Field>
      </div>
      <StatusLine phase={act.phase} message={act.message} />
      {!shown ? <p className="mt-2 text-sm">読み込み中…</p> : shown.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">該当する利用者がいません</p> : (
        <ul className="mt-2 flex flex-col gap-2">
          {shown.map((a) => (
            <li key={a.id} className="rounded-md border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{a.name}</span>
                <span className="text-xs text-muted-foreground">ID: {a.loginId} / {ROLE_LABEL[a.role] ?? a.role}</span>
                {!a.isActive && <StateBadge kind="error">利用停止(退職・無効)</StateBadge>}
                {a.reset && (
                  <StateBadge kind={a.reset.status === "used" ? "ok" : a.reset.status === "sent" ? "info" : a.reset.status === "unsent" ? "warn" : a.reset.status === "expired" ? "error" : "done"}>
                    再設定: {a.reset.status === "used" ? "使用済" : a.reset.status === "sent" ? "送信済" : a.reset.status === "unsent" ? "未送信" : a.reset.status === "expired" ? "期限切れ" : "取消"}
                  </StateBadge>
                )}
              </div>
              {a.reset && <p className="mt-1 text-sm">{a.reset.detail}(期限 {dt(a.reset.expiresAt)})</p>}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button variant="outline" size="sm" disabled={!a.isActive || act.phase === "saving"} onClick={() => issue(a)}>再設定リンクを発行・再送</Button>
                {a.reset && (a.reset.status === "unsent" || a.reset.status === "sent") && <Button variant="outline" size="sm" disabled={act.phase === "saving"} onClick={() => revoke(a)}>取消</Button>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Alert variant="warn" className="mt-3"><AlertDescription>本人確認は必ず行ってから発行してください。発行したリンクを知っている人は、その人のパスワードを変更できます。</AlertDescription></Alert>
    </Section>
  );
}

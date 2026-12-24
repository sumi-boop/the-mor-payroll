"use client";

/**
 * 従業員のホーム: 今日の日付と打刻状況、来店時のQR導線、シフト・希望提出への近道、未登録の個人情報。
 * - 個人情報は「状態」だけを使う(employee/private-profile/status)。住所・連絡先・口座などの値はこの画面に届かない。
 * - 取得に失敗したときは「未登録」とは表示しない(取得できなかったことだけを伝える)。従業員との紐付けが無い人には入力状況を出さない。
 * - 任意項目(住所・建物名・路線名)は未登録として扱わない(サーバーの完了状況に含まれないため)。
 * - 通信できないときに打刻・保存はしない(この画面は読み取り専用)。
 */
import { useEffect, useState } from "react";
import { ArrowUpRight, CalendarDays, ChevronRight, ClipboardList, QrCode } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StateBadge, api, hhmm, jstDay, todayJst, wd } from "../kit";
import { PayPreviewDetails } from "../pay-preview-details";

type PunchStateRes = {
  state: "off" | "working" | "break";
  events: { id: string; type: string; workDate: string; occurredAt: string }[];
};
type TodayShift = { id: string; startAt: string; endAt: string; storeName: string };
type ProfileStatus =
  | { applicable: false }
  | { applicable: true; exists: boolean; complete: boolean; items: { key: string; label: string; done: boolean }[]; bankAccountConfigured: boolean };

const PUNCH_LABEL: Record<string, string> = { clock_in: "出勤", break_start: "休憩開始", break_end: "休憩終了", clock_out: "退勤" };
const STATE_LABEL = { off: "勤務外", working: "勤務中", break: "休憩中" } as const;

/** 未登録の項目をタップしたとき、個人情報の画面で最初に入力する欄 */
export const PROFILE_FOCUS: Record<string, string> = {
  identity: "pp-name",
  station: "pp-station",
  bank: "pp-bcode",
};

type Loaded<T> = { status: "loading" } | { status: "error"; error: string } | { status: "ok"; data: T };

export function useApi<T>(path: string) {
  const [s, setS] = useState<Loaded<T>>({ status: "loading" });
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    void api<T>(path).then((r) => {
      if (alive) setS(r.ok ? { status: "ok", data: r.data } : { status: "error", error: r.error });
    });
    return () => { alive = false; };
  }, [path, n]);
  return {
    s,
    reload: () => {
      setS({ status: "loading" });
      setN((x) => x + 1);
    },
  };
}

function dateLabel(date: string) {
  return `${Number(date.slice(0, 4))}年${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日(${wd(date)})`;
}

const card = "border-t border-talmo-divider pt-4 sm:pt-5";
const cardTitle = "mb-3 text-base font-bold";

function Retry({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span role="status">{what}を読み込めませんでした。</span>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>もう一度読み込む</Button>
    </div>
  );
}

type MonthSummary =
  | { applicable: false }
  | { applicable: true; month: string; confirmedMinutes: number; provisionalMinutes: number; totalMinutes: number; workDays: number; provisionalDays: number; excludedDays: number; planned: { minutes: number; days: number; unspecified: number } };
type Wage = { applicable: false } | { applicable: true; kind: "hourly"; hourlyWage: number } | { applicable: true; kind: "monthly" | "unset" };
type OwnReset = { outcome: "queued" | "no_contact" | "rate_limited" | "mail_unavailable" | "admin_link_active"; message: string };

const hoursLabel = (min: number) => `${Math.floor(min / 60)}時間${String(min % 60).padStart(2, "0")}分`;

/** 当月の勤務(時間・日数)と現在の時給。時給は機微なので、端末保持から復旧したセッションでは自動では取らず、明示操作(追加確認つき)で表示する */
function MonthCard({ month }: { month: ReturnType<typeof useApi<MonthSummary>> }) {
  const [wage, setWage] = useState<{ status: "loading" } | { status: "locked" } | { status: "error" } | { status: "ok"; data: Wage }>({ status: "loading" });
  useEffect(() => {
    let alive = true;
    // 自動取得は追加確認の画面を開かない(通常のfetch)。確認が必要(復旧セッション)なら「表示する」ボタンに切り替える
    void (async () => {
      try {
        const res = await fetch("/api/talmo/employee/current-wage");
        const body = (await res.json().catch(() => ({}))) as { code?: string };
        if (!alive) return;
        if (res.ok) setWage({ status: "ok", data: body as unknown as Wage });
        else if (res.status === 403 && body.code === "step_up_required") setWage({ status: "locked" });
        else setWage({ status: "error" });
      } catch {
        if (alive) setWage({ status: "error" });
      }
    })();
    return () => { alive = false; };
  }, []);
  async function reveal() {
    const r = await api<Wage>("employee/current-wage"); // 追加確認(認証アプリ)のあと、取得をやり直す
    setWage(r.ok ? { status: "ok", data: r.data } : { status: r.status === 403 ? "locked" : "error" });
  }

  if (month.s.status === "ok" && !month.s.data.applicable) return null;
  const d = month.s.status === "ok" && month.s.data.applicable ? month.s.data : null;
  const hourlyWage = wage.status === "ok" && wage.data.applicable && wage.data.kind === "hourly" ? wage.data.hourlyWage : null;
  return (
    <section className={card} aria-labelledby="home-month-title" data-testid="home-month">
      <h2 id="home-month-title" className={cardTitle}>今月の勤務{d ? `(${Number(d.month.slice(5, 7))}月)` : ""}</h2>
      {month.s.status === "loading" && <p className="text-sm text-muted-foreground">読み込み中…</p>}
      {month.s.status === "error" && <Retry what="今月の勤務" onRetry={month.reload} />}
      {d && (
        <dl className="grid grid-cols-2 gap-x-2 gap-y-3 text-sm">
          <div className="min-w-0">
            <dt className="text-muted-foreground">実働時間</dt>
            <dd className="mt-1 text-[clamp(0.875rem,3.8vw,1.4rem)] leading-tight font-bold tabular-nums" data-testid="home-month-hours">{hoursLabel(d.totalMinutes)}</dd>
            <dd className="text-xs text-muted-foreground">勤務日数 <span data-testid="home-month-days">{d.workDays}日</span></dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">確定シフトの予定実働</dt>
            <dd className="mt-1 text-[clamp(0.875rem,3.8vw,1.4rem)] leading-tight font-bold tabular-nums" data-testid="home-month-planned">
              {d.planned.days === 0 ? "シフトなし" : d.planned.unspecified > 0 ? "一部未集計" : hoursLabel(d.planned.minutes)}
            </dd>
            {d.planned.days > 0 && <dd className="text-xs text-muted-foreground">{d.planned.days}日{d.planned.unspecified > 0 && `・予定休憩未設定 ${d.planned.unspecified}件`}</dd>}
          </div>
          {hourlyWage !== null && (
            <div className="min-w-0" data-testid="home-wage">
              <dt className="text-muted-foreground">現在の時給</dt>
              <dd className="mt-1 text-[clamp(0.875rem,3.8vw,1.4rem)] leading-tight font-bold tabular-nums" data-testid="home-wage-value">{hourlyWage.toLocaleString("ja-JP")}円</dd>
            </div>
          )}
        </dl>
      )}
      {d && d.provisionalMinutes > 0 && (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="home-month-provisional">
          うち{hoursLabel(d.provisionalMinutes)}は締め前の暫定値です。
        </p>
      )}
      {d && d.excludedDays > 0 && (
        <p className="mt-1 text-xs text-warn-text" data-testid="home-month-excluded">
          退勤の打刻漏れ・確認待ちの申請がある日が{d.excludedDays}日あり、含めていません。
        </p>
      )}
      {d && <p className="mt-2 text-xs text-muted-foreground">打刻実績から休憩を差し引いた時間です。</p>}

      {(!d || hourlyWage === null) && <div className="mt-3 text-sm" data-testid="home-wage">
        {wage.status === "loading" && <span className="text-muted-foreground">時給を確認中…</span>}
        {wage.status === "error" && <span role="status">時給を表示できませんでした。</span>}
        {wage.status === "locked" && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">時給は、追加の本人確認のあとに表示します。</span>
            <Button type="button" variant="outline" size="sm" className="min-h-10" data-testid="home-wage-reveal" onClick={() => void reveal()}>時給を表示する</Button>
          </div>
        )}
        {wage.status === "ok" && wage.data.applicable && (
          <p>
            <span className="text-muted-foreground">現在の時給 </span>
            {wage.data.kind === "hourly" && <span className="font-bold tabular-nums" data-testid="home-wage-value">{wage.data.hourlyWage.toLocaleString("ja-JP")}円</span>}
            {wage.data.kind === "monthly" && <span data-testid="home-wage-value">月給制のため、時給はありません</span>}
            {wage.data.kind === "unset" && <span data-testid="home-wage-value">未設定(給与担当にご確認ください)</span>}
          </p>
        )}
      </div>}
      <div className="mt-4 border-t border-talmo-divider pt-3">
        <h3 className="mb-2 text-sm font-semibold">今月の給与</h3>
        <PayPreviewDetails path="employee/pay-preview" />
      </div>
    </section>
  );
}

/** パスワード変更: 登録済みの認証用メールへ、期限つき・1回限りの再設定リンクを送る。宛先は入力できない。結果(受付/できない理由)を区別して出す */
function PasswordCard() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ kind: "ok" | "info" | "error"; text: string } | null>(null);
  async function send() {
    setBusy(true);
    setResult(null);
    const r = await api<OwnReset>("account/password-reset-request", { method: "POST", body: {} });
    setBusy(false);
    if (!r.ok) {
      setResult({ kind: "error", text: r.status === 429 ? "操作が多すぎます。しばらく待ってからお試しください。" : `失敗: ${r.error}` });
      return;
    }
    setResult({ kind: r.data.outcome === "queued" ? "ok" : "info", text: r.data.message });
  }
  return (
    <section className={card} aria-labelledby="home-password-title" data-testid="home-password">
      <h2 id="home-password-title" className={cardTitle}>パスワード変更</h2>
      <p className="mb-3 text-sm text-muted-foreground">登録済みの認証用メールに再設定リンクを送ります。</p>
      <Button type="button" variant="outline" className="h-12 w-full sm:w-auto" disabled={busy} data-testid="home-password-send" onClick={() => void send()}>
        {busy ? "送信を依頼中…" : "パスワード変更のメールを送る"}
      </Button>
      {result && (
        <p
          role={result.kind === "error" ? "alert" : "status"}
          data-testid="home-password-result"
          data-kind={result.kind}
          className={`mt-2 rounded-md border px-3 py-2 text-sm ${result.kind === "error" ? "border-error-field-border bg-error-field text-error-text" : result.kind === "ok" ? "border-result-field-border bg-result-field" : "border-warn-field-border bg-warn-field text-warn-text"}`}
        >
          {result.kind === "error" ? "✕ " : result.kind === "ok" ? "✓ " : "● "}{result.text}
        </p>
      )}
    </section>
  );
}

type RecoveryStatus =
  | { applicable: false }
  | { applicable: true; mailAvailable: boolean; registered: boolean; verified: boolean; shared: boolean; pending: boolean; pendingExpiresAt: string | null; mailStatus: "queued" | "sent" | "unsent" | null };

/**
 * 連絡先・認証用メールアドレス: 1回の入力で、プロフィールの連絡先とパスワード再設定の宛先を同じアドレスにそろえる。
 * 確認メールのリンクを(同じアカウントでログインして)開き「登録する」を押すまで、いまの設定は変わらない。アドレスは画面に再表示しない。
 */
function RecoveryEmailCard() {
  const st = useApi<RecoveryStatus>("account/recovery-email");
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ kind: "ok" | "info" | "error"; text: string } | null>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setResult(null);
    const r = await api<{ outcome: string; message: string }>("account/recovery-email/request", { method: "POST", body: { email, currentPassword: pw } });
    setBusy(false);
    setPw("");
    if (!r.ok) {
      setResult({ kind: "error", text: r.status === 429 ? "操作が多すぎます。しばらく待ってからお試しください。" : `失敗: ${r.error}` });
      return;
    }
    setResult({ kind: r.data.outcome === "queued" ? "ok" : "info", text: r.data.message });
    if (r.data.outcome === "queued") {
      setEmail("");
      st.reload();
    }
  }
  async function cancel() {
    setBusy(true);
    const r = await api("account/recovery-email/cancel", { method: "POST", body: {} });
    setBusy(false);
    setResult(r.ok ? { kind: "info", text: "確認待ちの申請を取り消しました。いまの設定は変わりません。" } : { kind: "error", text: `失敗: ${r.error}` });
    st.reload();
  }
  const tone = (k: "ok" | "info" | "error") => (k === "error" ? "border-error-field-border bg-error-field text-error-text" : k === "ok" ? "border-result-field-border bg-result-field" : "border-warn-field-border bg-warn-field text-warn-text");
  return (
    <section className={card} aria-labelledby="home-recovery-title" data-testid="home-recovery-email">
      <h2 id="home-recovery-title" className={cardTitle}>連絡先・認証用メールアドレス</h2>
      {st.s.status === "loading" && <p className="text-sm text-muted-foreground">登録状況を確認中…</p>}
      {st.s.status === "error" && (st.s.error.includes("権限") || st.s.error.includes("認証")
        ? <p className="text-sm" role="status" data-testid="home-recovery-restricted">パスワードだけの個人用ログインでは、メールアドレスの登録・変更はできません。通常のログイン(2段階認証つき)をしてから操作してください。</p>
        : <Retry what="登録状況" onRetry={st.reload} />)}
      {st.s.status === "ok" && !st.s.data.applicable && (
        <p className="text-sm" data-testid="home-recovery-unlinked">従業員情報と紐付いていないアカウントのため、ここからは登録できません。管理者にお問い合わせください。</p>
      )}
      {st.s.status === "ok" && st.s.data.applicable && (
        <div className="flex flex-col gap-3 text-sm">
          <p data-testid="home-recovery-state">
            {st.s.data.registered ? (st.s.data.shared ? "登録済み(確認済み): 連絡先とパスワード再設定の宛先は同じアドレスです。" : st.s.data.verified ? "パスワード再設定用のアドレスは確認済みです(連絡先とは未統一)。" : "パスワード再設定用のアドレスが登録されています(未確認)。") : "パスワード再設定用のアドレスは未登録です。"}
          </p>
          {st.s.data.pending && (
            <div className="rounded-md border border-warn-field-border bg-warn-field px-3 py-2 text-warn-text" role="status" data-testid="home-recovery-pending">
              <p>確認待ちです。入力したアドレスに届いたメールのリンクを、<b>このアカウントでログインした状態</b>で開き、「登録する」を押してください(期限: {st.s.data.pendingExpiresAt ? new Date(st.s.data.pendingExpiresAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }) : "30分以内"})。それまで、いまの設定は変わりません。</p>
              <p className="mt-1">メール: {st.s.data.mailStatus === "sent" ? "送信済み" : st.s.data.mailStatus === "queued" ? "送信待ち" : "未送信(送信設定を確認中)"}</p>
              <Button type="button" variant="outline" size="sm" className="mt-2 min-h-10" disabled={busy} onClick={() => void cancel()}>申請を取り消す</Button>
            </div>
          )}
          {!st.s.data.mailAvailable ? (
            <p className="text-warn-text" data-testid="home-recovery-unavailable">メールの送信設定が未完了のため、いまは登録できません。管理者にお問い合わせください。</p>
          ) : (
            <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3" data-testid="home-recovery-form">
              <p className="text-muted-foreground">アドレスは1回入力するだけです。確認メールのリンクを開いて登録すると、プロフィールの連絡先とパスワード再設定の宛先が同じアドレスになります。変更したときも、確認が済むまでは、いまのアドレスが使われます。</p>
              <label className="flex flex-col gap-1" htmlFor="recovery-email-input">新しいメールアドレス
                <input id="recovery-email-input" type="email" required maxLength={254} autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className="h-12 rounded-md border border-input bg-background px-3 text-base" />
              </label>
              <label className="flex flex-col gap-1" htmlFor="recovery-email-password">現在のパスワード(本人確認)
                <input id="recovery-email-password" type="password" required autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} className="h-12 rounded-md border border-input bg-background px-3 text-base" />
              </label>
              <Button type="submit" variant="outline" className="h-12 w-full sm:w-auto" disabled={busy} data-testid="home-recovery-send">{busy ? "処理中…" : "確認メールを送る"}</Button>
            </form>
          )}
        </div>
      )}
      {result && (
        <p role={result.kind === "error" ? "alert" : "status"} data-testid="home-recovery-result" data-kind={result.kind} className={`mt-2 rounded-md border px-3 py-2 text-sm ${tone(result.kind)}`}>
          {result.kind === "error" ? "✕ " : result.kind === "ok" ? "✓ " : "● "}{result.text}
        </p>
      )}
    </section>
  );
}

export function EmployeeHome({ go }: { go: (tab: string, focusId?: string) => void }) {
  // 描画のたびに時刻が変わらないよう、開いた時点の日付・時刻を固定する(ホームを開き直すと更新される)
  const [today] = useState(() => todayJst());
  const punch = useApi<PunchStateRes>("employee/punch");
  const profile = useApi<ProfileStatus>("employee/private-profile/status");
  const month = useApi<MonthSummary>("employee/month-summary");
  const todayShifts = useApi<TodayShift[]>(`employee/shifts?from=${today}&to=${today}`);

  // APIのeventsは昇順(古い順)。該当日の最後(=最新)のイベントを出す
  const lastEvent = punch.s.status === "ok" ? punch.s.data.events.filter((e) => e.workDate === today).at(-1) : undefined;

  return (
    <div className="flex flex-col gap-5 sm:gap-6" data-testid="employee-home">
      <section className="rounded-lg border border-talmo-divider bg-card px-4 py-4 sm:px-5 sm:py-5" aria-labelledby="home-punch-title">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 id="home-punch-title" className="text-base font-bold">今日の自分のシフト</h2>
          <p className="text-sm tabular-nums text-muted-foreground" data-testid="home-date">{dateLabel(today)}</p>
        </div>
        <div className="mt-3" data-testid="home-today-shifts">
          {todayShifts.s.status === "loading" && <p className="text-sm text-muted-foreground">今日のシフトを確認中…</p>}
          {todayShifts.s.status === "error" && <Retry what="今日のシフト" onRetry={todayShifts.reload} />}
          {todayShifts.s.status === "ok" && (todayShifts.s.data.length === 0
            ? <p className="text-lg font-semibold">今日の公開シフトはありません</p>
            : <ul className="space-y-2">{todayShifts.s.data.map((shift) => (
              <li key={shift.id} className="min-w-0">
                <p className="text-2xl leading-tight font-bold tabular-nums">{hhmm(shift.startAt)} <span aria-hidden="true">–</span><span className="sr-only">から</span> {jstDay(shift.endAt) > today && <span className="text-base">翌 </span>}{hhmm(shift.endAt)}</p>
                <p className="mt-0.5 break-words text-sm text-muted-foreground">{shift.storeName}</p>
              </li>
            ))}</ul>)}
        </div>
        <div className="mt-4 border-t border-talmo-divider pt-3">
        {punch.s.status === "loading" && <p className="text-sm text-muted-foreground">打刻状況を確認中…</p>}
        {punch.s.status === "error" && (
          <div className="flex flex-col gap-2">
            <p className="text-sm" role="status">打刻の状況を表示できません。{punch.s.error}</p>
            <div><Button type="button" variant="outline" size="sm" onClick={punch.reload}>もう一度読み込む</Button></div>
          </div>
        )}
        {punch.s.status === "ok" && (
          <p className="flex flex-wrap items-center gap-2 text-sm" data-testid="home-punch-state">
            <span className="sr-only">現在の勤務状態</span>
            <StateBadge kind={punch.s.data.state === "off" ? "info" : punch.s.data.state === "working" ? "ok" : "warn"}>{STATE_LABEL[punch.s.data.state]}</StateBadge>
            {lastEvent && <span className="text-sm text-muted-foreground">最後の打刻: {PUNCH_LABEL[lastEvent.type] ?? lastEvent.type} {hhmm(lastEvent.occurredAt)}</span>}
          </p>
        )}
        <Button type="button" className="mt-3 h-12 w-full justify-between px-3 text-base sm:max-w-64" onClick={() => go("punch")}>
          <span className="flex items-center gap-2"><QrCode className="size-5" aria-hidden="true" />QR打刻の案内</span>
          <ArrowUpRight className="size-4" aria-hidden="true" />
        </Button>
        <p className="mt-2 text-xs text-muted-foreground">店舗のQRをスマホの標準カメラで読み取ります。</p>
        </div>
      </section>

      <section aria-label="シフトの操作" className="divide-y divide-talmo-divider">
        <button type="button" className="flex min-h-12 w-full items-center gap-3 text-left text-sm font-semibold" onClick={() => go("shifts")}>
          <CalendarDays className="size-5 shrink-0 text-primary" aria-hidden="true" />シフトを見る
          <ChevronRight className="ml-auto size-4 text-muted-foreground" aria-hidden="true" />
        </button>
        <button type="button" className="flex min-h-12 w-full items-center gap-3 text-left text-sm font-semibold" onClick={() => go("prefs")}>
          <ClipboardList className="size-5 shrink-0 text-primary" aria-hidden="true" />希望を出す
          <ChevronRight className="ml-auto size-4 text-muted-foreground" aria-hidden="true" />
        </button>
      </section>

      <MonthCard month={month} />

      {profile.s.status === "loading" && <p className="text-sm text-muted-foreground">個人情報の入力状況を確認中…</p>}
      {profile.s.status === "error" && (
        <section className={card} aria-labelledby="home-profile-title">
          <h2 id="home-profile-title" className={cardTitle}>個人情報・振込口座</h2>
          <Retry what="入力状況" onRetry={profile.reload} />
        </section>
      )}
      {profile.s.status === "ok" && profile.s.data.applicable && (
        <section className={card} aria-labelledby="home-profile-title" data-testid="home-profile">
          <h2 id="home-profile-title" className={cardTitle}>個人情報・振込口座</h2>
          {profile.s.data.complete ? (
            <p className="text-sm" data-testid="home-profile-complete">必須の項目はすべて登録済みです。</p>
          ) : (
            <>
              <ul className="divide-y divide-talmo-divider">
                {profile.s.data.items.filter((i) => !i.done).map((i) => (
                  <li key={i.key}>
                    <button
                      type="button"
                      data-testid={`home-missing-${i.key}`}
                      className="flex min-h-12 w-full items-center justify-between gap-2 py-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => go("private", PROFILE_FOCUS[i.key])}
                    >
                      <span className="font-medium">{i.label}</span>
                      <span className="flex items-center gap-1 font-semibold text-warn-text">
                        未登録
                        <ChevronRight className="size-4" aria-hidden="true" />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      <PasswordCard />
      <RecoveryEmailCard />
    </div>
  );
}

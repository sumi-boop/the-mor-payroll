/**
 * 通知・メールの文面(自然な日本語)。
 * - 他人の個人情報・給与金額・口座・パスワード・トークンは文面に入れない(引数にも取らない)。
 *   明細公開の通知には対象月(本人の明細が公開された事実)だけを書き、金額は書かない。
 * - リンクは認証後の自アプリの画面(固定パス)。秘密のURLは本文に入れず、送信時に {{link}} へ差し込む。
 */
import type { NotificationType } from "./types";

export type Message = { type: NotificationType; title: string; body: string; linkPath: string };

/** "2026-12-05" → "12月5日" */
export function mdLabel(date: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  return m ? `${Number(m[1])}月${Number(m[2])}日` : date;
}
const periodLabel = (s: string, e: string) => `${mdLabel(s)}〜${mdLabel(e)}`;

/** 締切の表示(JST。"2026-12-20T18:00") → "12月20日 18:00" */
export function deadlineLabel(local: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})$/.exec(local);
  return m ? `${Number(m[1])}月${Number(m[2])}日 ${m[3]}` : local;
}

export function recruitOpen(p: { storeName: string; startDate: string; endDate: string; deadlineLocal?: string | null }): Message {
  const deadline = p.deadlineLocal ? `${deadlineLabel(p.deadlineLocal)}までに` : "";
  return {
    type: "shift_recruit_open",
    title: "シフト希望の募集が始まりました",
    body: `${p.storeName}の${periodLabel(p.startDate, p.endDate)}のシフト希望の募集が始まりました。${deadline}希望を提出してください。`,
    linkPath: "/talmo/employee?tab=prefs",
  };
}

export function shiftPublished(p: { storeName: string; startDate: string; endDate: string; version: number }): Message {
  return {
    type: "shift_published",
    title: p.version > 1 ? "シフトが更新されました" : "シフトが公開されました",
    body: `${p.storeName}の${periodLabel(p.startDate, p.endDate)}のシフト${p.version > 1 ? "が更新されました" : "が公開されました"}。自分のシフトを確認してください。`,
    linkPath: "/talmo/employee?tab=shifts",
  };
}

export function shiftChanged(p: { storeName: string; date: string }): Message {
  return {
    type: "shift_changed",
    title: "公開済みのシフトが変更されました",
    body: `${p.storeName}の${mdLabel(p.date)}のシフトが変更されました。内容を確認してください。`,
    linkPath: "/talmo/employee?tab=shifts",
  };
}

export function correctionDecided(p: { workDate: string; approved: boolean }): Message {
  return {
    type: "correction_decided",
    title: p.approved ? "修正申請が承認されました" : "修正申請が却下されました",
    body: `${mdLabel(p.workDate)}の勤怠の修正申請が${p.approved ? "承認" : "却下"}されました。${p.approved ? "" : "理由は修正申請の画面で確認できます。"}`,
    linkPath: "/talmo/employee?tab=fix",
  };
}

/** 給与明細の公開。金額・氏名は入れない(本人の明細が公開された事実と対象月だけ) */
export function payslipPublished(p: { targetMonth: string; version: number }): Message {
  const m = /^(\d{4})-(\d{2})$/.exec(p.targetMonth);
  const label = m ? `${m[1]}年${Number(m[2])}月分` : p.targetMonth;
  return {
    type: "payslip_published",
    title: "給与明細が公開されました",
    body: `${label}${p.version > 1 ? "(訂正版)" : ""}の給与明細が公開されました。ログインして確認してください。`,
    linkPath: "/talmo/employee?tab=slips",
  };
}

// ---- 秘密リンクつきのメール(本文の {{link}} は送信時にだけ差し込む。DBには雛形だけ) ----
export const LINK_PLACEHOLDER = "{{link}}";

export function invitationEmail(p: { companyName: string }): { subject: string; body: string } {
  return {
    subject: "【TALMO】アカウント登録のご案内",
    body: [
      `${p.companyName}のTALMOアカウント登録のご案内です。`,
      "",
      "下のリンクを開き、画面の案内に従ってパスワードを設定してください。リンクの有効期間は48時間です。",
      LINK_PLACEHOLDER,
      "",
      "・このリンクは1回だけ使えます。他の人に転送しないでください。",
      "・心当たりがない場合は、このメールを破棄してください。",
    ].join("\n"),
  };
}

export function passwordResetEmail(): { subject: string; body: string } {
  return {
    subject: "【TALMO】パスワード再設定のご案内",
    body: [
      "TALMOのパスワード再設定のご案内です。",
      "",
      "下のリンクを開き、新しいパスワードを設定してください。リンクの有効期間は30分です。",
      LINK_PLACEHOLDER,
      "",
      "・このリンクは1回だけ使えます。他の人に転送しないでください。",
      "・心当たりがない場合は、このメールを破棄してください。パスワードは変わりません。",
    ].join("\n"),
  };
}

/** 連絡先・認証用メールの確認。新しいアドレスにだけ送る。リンクは送信時に差し込む(DBの雛形には入らない) */
export function recoveryEmailConfirmEmail(): { subject: string; body: string } {
  return {
    subject: "【TALMO】メールアドレス登録の確認",
    body: [
      "TALMOで、このメールアドレスを「連絡先」と「パスワード再設定の宛先」として登録する操作がありました。",
      "",
      "登録するには、申請したご本人がTALMOにログインした状態で、下のリンクを開いて「登録する」を押してください。リンクの有効期間は30分です。",
      LINK_PLACEHOLDER,
      "",
      "・別の端末・ブラウザで開いた場合は、同じアカウントでログインしてから、もう一度このリンクを開いてください。",
      "・リンクを開くだけでは登録されません。このリンクは1回だけ使えます。他の人に転送しないでください。",
      "・心当たりがない場合は、このメールを破棄してください。登録は行われません。",
    ].join("\n"),
  };
}

/** 通知メールの本文: 通知文 + ログイン後の画面へのリンク(ログインが必要)+ 受信設定の案内 */
export function notificationEmailText(p: { body: string; baseUrl: string | null; linkPath: string | null; security: boolean }): string {
  const lines = [p.body, ""];
  if (p.baseUrl && p.linkPath) lines.push("ログインして確認する:", `${p.baseUrl}${p.linkPath}`, "");
  else lines.push("TALMOにログインして確認してください。", "");
  lines.push(
    p.security
      ? "このメールはセキュリティ上の重要なお知らせのため、受信設定にかかわらず送信しています。"
      : "このメールの受信は、TALMOの「お知らせ」画面でいつでも変更できます。",
    "心当たりのない場合は、このメールを破棄してください。"
  );
  return lines.join("\n");
}

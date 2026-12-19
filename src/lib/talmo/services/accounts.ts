/**
 * 従業員の招待・パスワード再設定(管理者側)。給与担当=自法人の全員、店長=担当店舗の従業員(ロールは従業員のみ)。
 * - トークンは1回だけ画面に返す(リンクのコピー用)。DBには hash だけ。メールにはリンクを暗号化した一時保管で渡す(送信後に消える)。
 * - 作成・取消・再発行はDB関数(app_auth.*)が、権限・旧トークンの失効・メールのoutbox・監査ログを1トランザクションで行う。
 * - 管理画面に出す状態: 招待 = 未送信/送信済/期限切れ/使用済/取消。メール送信が未設定なら「送信未設定」と明示する(黙って成功にしない)。
 */
import { randomUUID } from "node:crypto";
import { type Actor, type Db, HttpError, requireRole, scoped } from "../authz";
import { checkRateLimit } from "../rateLimit";
import { tenantDb } from "../tenant";
import { newToken } from "@/lib/auth/secretToken";
import { createInvitationDb, issuePasswordResetDb, requestOwnPasswordResetDb, revokeInvitationDb, revokePasswordResetDb } from "@/lib/auth/accountDb";
import { invitationEmail, passwordResetEmail } from "@/lib/notify/messages";
import { canEmailSecretLinks, publicBaseUrl } from "@/lib/notify/config";
import { normalizeEmail, sealContactEmail, sealSecretLink } from "@/lib/notify/secretMail";
import { isPiiEncryptionConfigured } from "../pii";
import { inviteLinkPath, resetLinkPath } from "@/lib/notify/links";


export type InvitationStatus = "unsent" | "sent" | "expired" | "used" | "revoked";

type DeliveryLite = { status: string; blockedReason: string | null; lastErrorCode: string | null } | undefined;

/** 招待の状態(管理画面の表示)。配信の詳細は detail に文字で出す */
export function deriveInvitationStatus(
  inv: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date; emailRegistered: boolean },
  delivery: DeliveryLite,
  now: Date
): { status: InvitationStatus; detail: string } {
  if (inv.acceptedAt) return { status: "used", detail: "登録済み" };
  if (inv.revokedAt) return { status: "revoked", detail: "取り消されました" };
  if (inv.expiresAt <= now) return { status: "expired", detail: "有効期限が切れました。再発行してください" };
  if (!inv.emailRegistered) return { status: "unsent", detail: "メール未登録(リンクをコピーして本人へ共有してください)" };
  if (!delivery) return { status: "unsent", detail: "メール未送信(メール送信の準備が未設定です。リンクをコピーして共有できます)" };
  return deliveryState(delivery, "招待メール");
}

function deliveryState(d: NonNullable<DeliveryLite>, what: string): { status: InvitationStatus; detail: string } {
  switch (d.status) {
    case "sent":
      return { status: "sent", detail: `${what}を送信しました` };
    case "queued":
    case "sending":
      return { status: "unsent", detail: `${what}は送信待ちです` };
    case "blocked":
      return { status: "unsent", detail: d.blockedReason === "provider_unconfigured" ? "送信未設定(メール送信が未設定です。リンクをコピーして共有できます)" : "送信できません(宛先なし)" };
    case "failed":
      return { status: "unsent", detail: `${what}の送信に失敗しました(${d.lastErrorCode ?? "不明"})。リンクの再発行をしてください` };
    case "expired":
      return { status: "unsent", detail: `${what}の送信期限が切れました` };
    default:
      return { status: "unsent", detail: `${what}は送信されていません` };
  }
}

const INVITATION_SELECT = {
  id: true, employeeId: true, role: true, emailRegistered: true, createdAt: true, expiresAt: true,
  revokedAt: true, revokeReason: true, acceptedAt: true, failedAttempts: true,
} as const; // tokenHash・暗号化メールは読めない(列権限)
const DELIVERY_SELECT = { refId: true, status: true, blockedReason: true, lastErrorCode: true, createdAt: true } as const;

function requireIssuer(actor: Actor) {
  requireRole(actor, "payroll", "manager");
}

/** 登録の候補(在籍・未登録の従業員)。店長は担当店舗の従業員だけ */
async function listCandidatesImpl(db: Db, actor: Actor) {
  requireIssuer(actor);
  const rows = await tenantDb(db, actor).employees.invitable(actor.role === "manager" ? actor.managedStoreIds : undefined);
  return rows;
}

async function listInvitationsImpl(db: Db, actor: Actor, opts: { now?: Date } = {}) {
  requireIssuer(actor);
  const now = opts.now ?? new Date();
  const invs = await db.accountInvitation.findMany({
    where: { companyId: actor.companyId },
    select: INVITATION_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 100,
  });
  const ids = invs.map((i) => i.id);
  const deliveries = ids.length
    ? await db.notificationDelivery.findMany({ where: { companyId: actor.companyId, refKind: "account_invitation", refId: { in: ids } }, select: DELIVERY_SELECT, orderBy: { createdAt: "desc" } })
    : [];
  const latest = new Map<string, (typeof deliveries)[number]>();
  for (const d of deliveries) if (d.refId && !latest.has(d.refId)) latest.set(d.refId, d);
  const emps = await tenantDb(db, actor).employees.briefs(invs.map((i) => i.employeeId));
  const byEmp = new Map(emps.map((e) => [e.id, e]));
  return invs.map((i) => {
    const s = deriveInvitationStatus(i, latest.get(i.id), now);
    const e = byEmp.get(i.employeeId);
    return {
      id: i.id, employeeId: i.employeeId, employeeName: e?.name ?? "(不明)", employeeNumber: e?.employeeNumber ?? null, role: i.role,
      status: s.status, detail: s.detail, emailRegistered: i.emailRegistered, createdAt: i.createdAt.toISOString(), expiresAt: i.expiresAt.toISOString(),
    };
  });
}

function mapCreateCode(code: string): never {
  if (code === "employee_not_found") throw new HttpError(404, "従業員が見つかりません");
  if (code === "forbidden") throw new HttpError(403, "この操作を行う権限がありません");
  if (code === "employee_inactive") throw new HttpError(409, "在籍中の従業員ではありません");
  if (code === "has_user") throw new HttpError(409, "すでにアカウントがあります。ログインできない場合は「パスワード再発行」を使ってください");
  throw new HttpError(500, "処理に失敗しました");
}

async function issueInvitation(db: Db, actor: Actor, a: { employeeId: string; role: string; email?: string | null; reuseEmail: boolean }) {
  checkRateLimit(actor.userId, "accounts:issue", 30);
  const email = normalizeEmail(a.email);
  if (email === undefined) throw new HttpError(400, "メールアドレスの形式が正しくありません");
  const { token, hash } = newToken();
  const id = randomUUID();
  const company = await db.company.findUniqueOrThrow({ where: { id: actor.companyId }, select: { name: true } });
  const tpl = invitationEmail({ companyName: company.name });

  let encEmail: string | null = null;
  let emailKv: number | null = null;
  let emailNote: string | null = null;
  if (email) {
    if (isPiiEncryptionConfigured()) {
      const s = sealContactEmail(email, actor.companyId, a.employeeId);
      encEmail = s.encrypted;
      emailKv = s.keyVersion;
    } else {
      emailNote = "暗号鍵が未設定のためメールアドレスを保存できません。リンクをコピーして本人へ共有してください";
    }
  }
  let cipher: string | null = null;
  let cipherKv: number | null = null;
  const base = publicBaseUrl();
  if ((encEmail || a.reuseEmail) && canEmailSecretLinks() && base) {
    const s = sealSecretLink(`${base}${inviteLinkPath(token)}`, "account_invitation", id);
    cipher = s.encrypted;
    cipherKv = s.keyVersion;
  }

  const code = await createInvitationDb(db, {
    id, employeeId: a.employeeId, role: a.role, tokenHash: hash, now: new Date(),
    encEmail, emailKeyVersion: emailKv, reuseEmail: a.reuseEmail, subject: tpl.subject, body: tpl.body, cipher, cipherKeyVersion: cipherKv,
  });
  if (code !== "ok") mapCreateCode(code);

  const row = await db.accountInvitation.findUniqueOrThrow({ where: { id }, select: INVITATION_SELECT });
  const emailQueued = row.emailRegistered && cipher !== null;
  if (row.emailRegistered && cipher === null && !emailNote) emailNote = "メール送信の準備(公開URL・暗号鍵)が未設定のため、リンクをコピーして本人へ共有してください";
  return { id, linkPath: inviteLinkPath(token), expiresAt: row.expiresAt.toISOString(), emailRegistered: row.emailRegistered, emailQueued, emailNote };
}

async function createInvitationImpl(db: Db, actor: Actor, input: { employeeId: string; role: "employee" | "manager"; email?: string | null }) {
  requireIssuer(actor);
  return issueInvitation(db, actor, { employeeId: input.employeeId, role: input.role, email: input.email, reuseEmail: false });
}

/** 再発行(再送): 旧い有効な招待は同時に失効し、新しいリンクを発行する。メールが登録済みなら同じ宛先へ送り直す */
async function reissueInvitationImpl(db: Db, actor: Actor, input: { id: string }) {
  requireIssuer(actor);
  const inv = await db.accountInvitation.findFirst({ where: { id: input.id, companyId: actor.companyId }, select: INVITATION_SELECT });
  if (!inv) throw new HttpError(404, "招待が見つかりません");
  if (inv.acceptedAt) throw new HttpError(409, "すでに登録が完了しています");
  return issueInvitation(db, actor, { employeeId: inv.employeeId, role: inv.role, email: null, reuseEmail: true });
}

async function revokeInvitationImpl(db: Db, actor: Actor, input: { id: string }) {
  requireIssuer(actor);
  const r = await revokeInvitationDb(db, input.id, new Date());
  if (r === "not_found") throw new HttpError(404, "招待が見つかりません");
  if (r === "not_open") throw new HttpError(409, "この招待はすでに使用済みまたは取り消し済みです");
  return { ok: true };
}

// ---------------- パスワード再発行(管理者) ----------------

async function listAccountsImpl(db: Db, actor: Actor, opts: { now?: Date } = {}) {
  requireIssuer(actor);
  const now = opts.now ?? new Date();
  const users = await db.user.findMany({
    where: {
      companyId: actor.companyId,
      ...(actor.role === "manager" ? { role: "employee", employee: { stores: { some: { storeId: { in: actor.managedStoreIds } } } } } : {}),
    },
    select: { id: true, name: true, loginId: true, role: true, isActive: true, employee: { select: { employeeNumber: true, status: true } } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: 500,
  });
  const ids = users.map((u) => u.id);
  const tokens = ids.length
    ? await db.passwordResetToken.findMany({
        where: { companyId: actor.companyId, userId: { in: ids } },
        select: { id: true, userId: true, origin: true, createdAt: true, expiresAt: true, usedAt: true, revokedAt: true },
        orderBy: { createdAt: "desc" },
      })
    : [];
  const latest = new Map<string, (typeof tokens)[number]>();
  for (const t of tokens) if (!latest.has(t.userId)) latest.set(t.userId, t);
  const deliveries = latest.size
    ? await db.notificationDelivery.findMany({
        where: { companyId: actor.companyId, refKind: "password_reset", refId: { in: [...latest.values()].map((t) => t.id) } },
        select: DELIVERY_SELECT,
        orderBy: { createdAt: "desc" },
      })
    : [];
  const dByRef = new Map<string, (typeof deliveries)[number]>();
  for (const d of deliveries) if (d.refId && !dByRef.has(d.refId)) dByRef.set(d.refId, d);
  return users.map((u) => {
    const t = latest.get(u.id);
    let reset: { status: string; detail: string; expiresAt: string } | null = null;
    if (t) {
      if (t.usedAt) reset = { status: "used", detail: "使用済み", expiresAt: t.expiresAt.toISOString() };
      else if (t.revokedAt) reset = { status: "revoked", detail: "取り消されました", expiresAt: t.expiresAt.toISOString() };
      else if (t.expiresAt <= now) reset = { status: "expired", detail: "有効期限が切れました", expiresAt: t.expiresAt.toISOString() };
      else {
        const d = dByRef.get(t.id);
        reset = { status: d ? deliveryState(d, "再設定メール").status : "unsent", detail: d ? deliveryState(d, "再設定メール").detail : "メールなし(リンクをコピーして共有してください)", expiresAt: t.expiresAt.toISOString() };
      }
    }
    return {
      id: u.id, name: u.name, loginId: u.loginId, role: u.role, isActive: u.isActive && u.employee?.status !== "resigned",
      employeeNumber: u.employee?.employeeNumber ?? null, reset,
    };
  });
}

async function issuePasswordResetImpl(db: Db, actor: Actor, input: { userId: string }) {
  requireIssuer(actor);
  checkRateLimit(actor.userId, "accounts:issue", 30);
  const { token, hash } = newToken();
  const id = randomUUID();
  const tpl = passwordResetEmail();
  const base = publicBaseUrl();
  let cipher: string | null = null;
  let cipherKv: number | null = null;
  if (canEmailSecretLinks() && base) {
    const s = sealSecretLink(`${base}${resetLinkPath(token)}`, "password_reset", id);
    cipher = s.encrypted;
    cipherKv = s.keyVersion;
  }
  const code = await issuePasswordResetDb(db, { id, userId: input.userId, tokenHash: hash, now: new Date(), subject: tpl.subject, body: tpl.body, cipher, cipherKeyVersion: cipherKv });
  if (code === "not_found") throw new HttpError(404, "利用者が見つかりません");
  if (code === "forbidden") throw new HttpError(403, "この操作を行う権限がありません");
  if (code === "inactive") throw new HttpError(409, "無効化または退職済みのためパスワードを再発行できません");
  const mail = code === "ok_mail" && cipher !== null;
  return {
    id, linkPath: resetLinkPath(token), expiresInMinutes: 30, emailQueued: mail,
    emailNote: code === "ok_mail" && cipher === null ? "メール送信の準備(公開URL・暗号鍵)が未設定のため、リンクをコピーして本人へ共有してください" : code === "ok_link" ? "連絡先メールが未登録のため、リンクをコピーして本人へ共有してください" : null,
  };
}

export type OwnResetOutcome = "queued" | "no_contact" | "rate_limited" | "mail_unavailable" | "admin_link_active";

/**
 * 個人ページの「パスワード変更」: ログイン本人の認証用連絡先(user_contacts)へ、既存のワンタイム・30分期限の再設定リンクを送る。
 * 宛先・ログインIDは入力に取らない(本人はセッションから決まり、宛先はDBの user_contacts)。応答は結果の種類を区別して返す:
 *   queued = メールの送信キューに受け付けた(送信完了ではない) / mail_unavailable = このサーバーはメールにリンクを載せられない構成(何も作らない) / ほか
 */
async function requestOwnPasswordResetImpl(db: Db, actor: Actor): Promise<{ outcome: OwnResetOutcome; message: string; expiresInMinutes?: number }> {
  requireRole(actor, "employee", "manager", "payroll"); // API(account/password-reset-request)の許可ロールと一致。本人はセッション(DB側のコンテキスト)で決まる
  if (!canEmailSecretLinks()) {
    return { outcome: "mail_unavailable", message: "メールの送信設定が未完了のため、いまはメールでの再設定は使えません。管理者に再設定リンクの発行を依頼してください。" };
  }
  const base = publicBaseUrl();
  if (!base) return { outcome: "mail_unavailable", message: "メールの送信設定が未完了のため、いまはメールでの再設定は使えません。管理者に再設定リンクの発行を依頼してください。" };
  const { token, hash } = newToken();
  const id = randomUUID();
  const tpl = passwordResetEmail();
  const sealed = sealSecretLink(`${base}${resetLinkPath(token)}`, "password_reset", id);
  const code = await requestOwnPasswordResetDb(db, { id, tokenHash: hash, now: new Date(), subject: tpl.subject, body: tpl.body, cipher: sealed.encrypted, cipherKeyVersion: sealed.keyVersion });
  switch (code) {
    case "ok_mail":
      return { outcome: "queued", expiresInMinutes: 30, message: "登録済みの認証用メールアドレスへ、再設定のご案内を送る準備ができました(送信の受付です。届くまで数分かかることがあります)。リンクは30分間・1回だけ使えます。" };
    case "no_contact":
      return { outcome: "no_contact", message: "認証用のメールアドレスが登録されていないため、メールでは再設定できません。管理者に再設定リンクの発行を依頼してください。" };
    case "rate_limited":
      return { outcome: "rate_limited", message: "再設定の依頼が多すぎます。1時間ほど待ってからお試しください。" };
    case "admin_link_active":
      return { outcome: "admin_link_active", message: "管理者が発行した再設定リンクがまだ有効です。そちらを使うか、期限(30分)が切れてからお試しください。" };
    case "inactive":
      throw new HttpError(403, "このアカウントは利用できません");
    default:
      throw new HttpError(403, "この操作を行う権限がありません");
  }
}

async function revokePasswordResetImpl(db: Db, actor: Actor, input: { userId: string }) {
  requireIssuer(actor);
  const r = await revokePasswordResetDb(db, input.userId, new Date());
  if (r === "not_found") throw new HttpError(404, "利用者が見つかりません");
  if (r === "not_open") throw new HttpError(409, "取り消せる再設定リンクがありません");
  return { ok: true };
}

export const listCandidates = scoped(listCandidatesImpl);
export const listInvitations = scoped(listInvitationsImpl);
export const createInvitation = scoped(createInvitationImpl);
export const reissueInvitation = scoped(reissueInvitationImpl);
export const revokeInvitation = scoped(revokeInvitationImpl);
export const listAccounts = scoped(listAccountsImpl);
export const issuePasswordReset = scoped(issuePasswordResetImpl);
export const revokePasswordReset = scoped(revokePasswordResetImpl);
export const requestOwnPasswordReset = scoped(requestOwnPasswordResetImpl);

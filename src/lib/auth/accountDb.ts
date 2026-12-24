/**
 * 招待・パスワード再設定のDB関数(schema app_auth)の呼び出し。
 *  - 管理系(create_invitation / revoke_invitation / issue_password_reset / revoke_password_reset): 検証済みの法人コンテキストの中で呼ぶ。
 *  - 公開系(inspect_* / accept_invitation / request_password_reset / complete_password_reset): 未ログイン。トークンのhashだけが資格。
 * 秘密(トークン平文・パスワード平文)はここへ渡らない(hash・暗号文だけ)。
 */
import type { Prisma, PrismaClient } from "@prisma/client";

type Db = Prisma.TransactionClient | PrismaClient;

export type CreateInvitationCode = "ok" | "employee_not_found" | "forbidden" | "employee_inactive" | "has_user";

export async function createInvitationDb(
  tx: Db,
  a: {
    id: string; employeeId: string; role: string; tokenHash: string; now: Date;
    encEmail: string | null; emailKeyVersion: number | null; reuseEmail: boolean;
    subject: string; body: string; cipher: string | null; cipherKeyVersion: number | null;
  }
): Promise<CreateInvitationCode> {
  const rows = await tx.$queryRaw<{ s: CreateInvitationCode }[]>`
    SELECT app_auth.create_invitation(${a.id}, ${a.employeeId}, ${a.role}, ${a.tokenHash}, ${a.now}::timestamptz,
      ${a.encEmail}, ${a.emailKeyVersion}::int, ${a.reuseEmail}, ${a.subject}, ${a.body}, ${a.cipher}, ${a.cipherKeyVersion}::int) AS s`;
  return rows[0].s;
}

export async function revokeInvitationDb(tx: Db, id: string, now: Date): Promise<"ok" | "not_found" | "not_open"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "not_found" | "not_open" }[]>`SELECT app_auth.revoke_invitation(${id}, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export type IssueResetCode = "ok_mail" | "ok_link" | "not_found" | "forbidden" | "inactive";

export async function issuePasswordResetDb(
  tx: Db,
  a: { id: string; userId: string; tokenHash: string; now: Date; subject: string; body: string; cipher: string | null; cipherKeyVersion: number | null }
): Promise<IssueResetCode> {
  const rows = await tx.$queryRaw<{ s: IssueResetCode }[]>`
    SELECT app_auth.issue_password_reset(${a.id}, ${a.userId}, ${a.tokenHash}, ${a.now}::timestamptz, ${a.subject}, ${a.body}, ${a.cipher}, ${a.cipherKeyVersion}::int) AS s`;
  return rows[0].s;
}

export type OwnResetCode = "ok_mail" | "no_contact" | "rate_limited" | "admin_link_active" | "inactive" | "forbidden";

/** ログイン中の本人(DBの法人コンテキストの本人)の認証用連絡先宛てに再設定リンクを申請する。宛先・ログインIDは引数に取らない */
export async function requestOwnPasswordResetDb(
  tx: Db,
  a: { id: string; tokenHash: string; now: Date; subject: string; body: string; cipher: string; cipherKeyVersion: number }
): Promise<OwnResetCode> {
  const rows = await tx.$queryRaw<{ s: OwnResetCode }[]>`
    SELECT app_auth.request_own_password_reset(${a.id}, ${a.tokenHash}, ${a.now}::timestamptz, ${a.subject}, ${a.body}, ${a.cipher}, ${a.cipherKeyVersion}::int) AS s`;
  return rows[0].s;
}

export async function revokePasswordResetDb(tx: Db, userId: string, now: Date): Promise<"ok" | "not_found" | "not_open"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "not_found" | "not_open" }[]>`SELECT app_auth.revoke_password_reset(${userId}, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

// ---- 公開(未ログイン) ----
export type InvitationInspect = {
  status: "valid" | "used" | "revoked" | "expired" | "invalid";
  employeeName: string | null;
  verifierKind: "birth_date" | "employee_number" | "none" | null;
  role: string | null;
  emailRegistered: boolean | null;
};

export async function inspectInvitationDb(db: Db, tokenHash: string, now: Date): Promise<InvitationInspect> {
  const rows = await db.$queryRaw<InvitationInspect[]>`SELECT * FROM app_auth.inspect_invitation(${tokenHash}, ${now}::timestamptz)`;
  return rows[0];
}

export type AcceptCode = "ok" | "invalid" | "used" | "revoked" | "expired" | "verify_failed" | "locked" | "login_taken";

export async function acceptInvitationDb(
  db: Db,
  a: { tokenHash: string; now: Date; verifier: string; loginId: string; passwordHash: string; userId: string; emailNotify: boolean }
): Promise<AcceptCode> {
  const rows = await db.$queryRaw<{ s: AcceptCode }[]>`
    SELECT app_auth.accept_invitation(${a.tokenHash}, ${a.now}::timestamptz, ${a.verifier}, ${a.loginId}, ${a.passwordHash}, ${a.userId}, ${a.emailNotify}) AS s`;
  return rows[0].s;
}

export async function requestPasswordResetDb(
  db: Db,
  a: { loginId: string; id: string; tokenHash: string; now: Date; subject: string; body: string; cipher: string; cipherKeyVersion: number }
): Promise<void> {
  await db.$executeRaw`
    SELECT app_auth.request_password_reset(${a.loginId}, ${a.id}, ${a.tokenHash}, ${a.now}::timestamptz, ${a.subject}, ${a.body}, ${a.cipher}, ${a.cipherKeyVersion}::int)`;
}

export type ResetInspect = { status: "valid" | "used" | "revoked" | "expired" | "invalid"; loginId: string | null };

export async function inspectPasswordResetDb(db: Db, tokenHash: string, now: Date): Promise<ResetInspect> {
  const rows = await db.$queryRaw<ResetInspect[]>`SELECT * FROM app_auth.inspect_password_reset(${tokenHash}, ${now}::timestamptz)`;
  return rows[0];
}

export type CompleteResetCode = "ok" | "invalid" | "used" | "revoked" | "expired" | "inactive";

export async function completePasswordResetDb(db: Db, a: { tokenHash: string; now: Date; passwordHash: string }): Promise<CompleteResetCode> {
  const rows = await db.$queryRaw<{ s: CompleteResetCode }[]>`SELECT app_auth.complete_password_reset(${a.tokenHash}, ${a.now}::timestamptz, ${a.passwordHash}) AS s`;
  return rows[0].s;
}

// ---- 連絡先・認証用の兼用メールの登録(ログイン中の本人。対象は DB の法人コンテキストの本人だけ。宛先の平文は渡さない) ----
export type RecoveryRequestCode = "ok_mail" | "no_employee" | "inactive" | "rate_limited" | "forbidden" | "credentials_changed";

export async function recoveryEmailRequestDb(
  tx: Db,
  a: {
    id: string; tokenHash: string; now: Date; encryptedEmail: string; keyVersion: number; subject: string; body: string; cipher: string; cipherKeyVersion: number;
    /** パスワード確認に使った利用者の行の版。DBがロック下で照合し、食い違えば申請を作らない */
    expectedSessionVersion: number; expectedTwoFactorVersion: number; expectedEmployeeId: string;
  }
): Promise<RecoveryRequestCode> {
  const rows = await tx.$queryRaw<{ s: RecoveryRequestCode }[]>`
    SELECT app_auth.recovery_email_request(${a.id}, ${a.tokenHash}, ${a.now}::timestamptz, ${a.encryptedEmail}, ${a.keyVersion}::int, ${a.subject}, ${a.body}, ${a.cipher}, ${a.cipherKeyVersion}::int,
      ${a.expectedSessionVersion}::int, ${a.expectedTwoFactorVersion}::int, ${a.expectedEmployeeId}) AS s`;
  return rows[0].s;
}

export type RecoveryStatusRow = {
  linked: boolean; registered: boolean; verified: boolean; profileLinked: boolean;
  pending: boolean; pendingExpiresAt: string | null; mailStatus: string | null;
};

export async function recoveryEmailStatusDb(tx: Db, now: Date): Promise<RecoveryStatusRow> {
  const rows = await tx.$queryRaw<{ s: RecoveryStatusRow }[]>`SELECT app_auth.recovery_email_status(${now}::timestamptz) AS s`;
  return rows[0].s;
}

export async function recoveryEmailCancelDb(tx: Db, now: Date): Promise<"ok" | "not_open"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "not_open" }[]>`SELECT app_auth.recovery_email_cancel(${now}::timestamptz) AS s`;
  return rows[0].s;
}

export type RecoveryLinkCode = "valid" | "invalid" | "wrong_account" | "used" | "revoked" | "expired";

export async function recoveryEmailInspectDb(tx: Db, tokenHash: string, now: Date): Promise<RecoveryLinkCode> {
  const rows = await tx.$queryRaw<{ s: RecoveryLinkCode }[]>`SELECT app_auth.recovery_email_inspect(${tokenHash}, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export type RecoveryConfirmRow = { status: Exclude<RecoveryLinkCode, "valid"> | "ok"; employeeId: string | null; encryptedEmail: string | null; keyVersion: number | null };

export async function recoveryEmailConfirmDb(tx: Db, tokenHash: string, now: Date): Promise<RecoveryConfirmRow> {
  const rows = await tx.$queryRaw<RecoveryConfirmRow[]>`SELECT * FROM app_auth.recovery_email_confirm(${tokenHash}, ${now}::timestamptz)`;
  return rows[0];
}

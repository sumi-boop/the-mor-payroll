import "server-only";
/**
 * 未ログインの招待登録・パスワード再設定の本体(APIルートから呼ぶ)。
 * トークンの平文はこの層でhashにし、DBにもログにも渡さない。パスワードは既存方式(bcrypt)でhash化してから渡す。
 */
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { HttpError } from "@/lib/talmo/httpError";
import { hashPassword } from "./password";
import { checkPassword, normalizeLoginId } from "./passwordPolicy";
import { hashIfWellFormed, newToken } from "./secretToken";
import {
  acceptInvitationDb, completePasswordResetDb, inspectInvitationDb, inspectPasswordResetDb, requestPasswordResetDb,
  type AcceptCode, type CompleteResetCode,
} from "./accountDb";
import { recordAuditLog } from "@/lib/audit";
import { passwordResetEmail } from "@/lib/notify/messages";
import { canEmailSecretLinks, publicBaseUrl } from "@/lib/notify/config";
import { sealSecretLink } from "@/lib/notify/secretMail";
import { resetLinkPath } from "@/lib/notify/links";

const STATUS_MESSAGE: Record<string, string> = {
  invalid: "リンクが正しくありません。メールのリンクをもう一度開くか、管理者に再発行を依頼してください。",
  used: "このリンクはすでに使用されています。ログインできない場合は、管理者に再発行を依頼してください。",
  revoked: "このリンクは無効になりました。管理者に再発行を依頼してください。",
  expired: "リンクの有効期限が切れています。管理者に再発行を依頼してください。",
  locked: "本人確認に複数回失敗したため、このリンクは無効になりました。管理者に再発行を依頼してください。",
  inactive: "このアカウントは利用できません。管理者にお問い合わせください。",
};
const tokenError = (status: string) => new HttpError(status === "invalid" || status === "used" ? 400 : 410, STATUS_MESSAGE[status] ?? STATUS_MESSAGE.invalid);

export async function inspectInvitation(token: unknown) {
  const hash = hashIfWellFormed(token);
  if (!hash) return { status: "invalid" as const };
  const r = await inspectInvitationDb(prisma, hash, new Date());
  return r.status === "valid"
    ? { status: r.status, employeeName: r.employeeName, verifierKind: r.verifierKind, role: r.role, emailRegistered: r.emailRegistered }
    : { status: r.status };
}

/** 本人確認の入力を、DBの比較用に正規化する(生年月日 → YYYY-MM-DD / 従業員番号 → NFKC・trim) */
export function normalizeVerifier(kind: string | null, raw: string): string {
  const v = raw.normalize("NFKC").trim();
  if (kind === "birth_date") {
    const m = /^(\d{4})[-/.年]?(\d{1,2})[-/.月]?(\d{1,2})日?$/.exec(v);
    return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
  }
  return v;
}

export async function acceptInvitation(input: { token: unknown; verifier: string; loginId: string; password: string; confirmPassword: string; emailNotify: boolean }) {
  const hash = hashIfWellFormed(input.token);
  if (!hash) throw tokenError("invalid");
  const now = new Date();
  const info = await inspectInvitationDb(prisma, hash, now); // 安価な確認を先に(無効なトークンでbcryptの計算をさせない)
  if (info.status !== "valid") throw tokenError(info.status);

  const loginId = normalizeLoginId(input.loginId);
  if (!loginId) throw new HttpError(400, "ログインIDは半角英数字と . _ - @ で3〜64文字にしてください");
  if (input.password !== input.confirmPassword) throw new HttpError(400, "確認用のパスワードが一致しません");
  const policy = checkPassword(input.password, { loginId, names: info.employeeName ? [info.employeeName] : [] });
  if (!policy.ok) throw new HttpError(400, policy.message);
  const verifier = normalizeVerifier(info.verifierKind, input.verifier);
  if (info.verifierKind !== "none" && verifier === "") {
    throw new HttpError(400, info.verifierKind === "birth_date" ? "生年月日を入力してください(例: 1990-04-01)" : "従業員番号を入力してください");
  }

  const passwordHash = await hashPassword(input.password);
  const code: AcceptCode = await acceptInvitationDb(prisma, { tokenHash: hash, now, verifier, loginId, passwordHash, userId: randomUUID(), emailNotify: input.emailNotify });
  if (code === "ok") return { ok: true as const };
  if (code === "verify_failed") {
    await recordAuditLog({ action: "invitation_verify_failed" });
    throw new HttpError(400, info.verifierKind === "birth_date" ? "生年月日が一致しません。もう一度確認してください" : "従業員番号が一致しません。もう一度確認してください");
  }
  if (code === "login_taken") throw new HttpError(409, "そのログインIDはすでに使われています。別のIDにしてください");
  throw tokenError(code);
}

/** 本人の再設定申請。存在の有無・連絡先の有無・送信の可否にかかわらず呼び出し側は同じ応答を返す(ここは何も返さない) */
export async function requestPasswordReset(loginIdRaw: string): Promise<void> {
  const loginId = loginIdRaw.normalize("NFKC").trim();
  if (!loginId || loginId.length > 128) return;
  if (!canEmailSecretLinks()) return; // メールにリンクを載せられない構成では、本人申請は成立しない(管理者がリンクを発行する)
  const base = publicBaseUrl()!;
  const { token, hash } = newToken();
  const id = randomUUID();
  const tpl = passwordResetEmail();
  // 暗号文は、利用者の有無に関わらず同じ手順で作る(処理時間・分岐で存在が分からないようにする)
  const { encrypted, keyVersion } = sealSecretLink(`${base}${resetLinkPath(token)}`, "password_reset", id);
  await requestPasswordResetDb(prisma, { loginId, id, tokenHash: hash, now: new Date(), subject: tpl.subject, body: tpl.body, cipher: encrypted, cipherKeyVersion: keyVersion });
}

export async function inspectPasswordReset(token: unknown) {
  const hash = hashIfWellFormed(token);
  if (!hash) return { status: "invalid" as const };
  const r = await inspectPasswordResetDb(prisma, hash, new Date());
  return r.status === "valid" ? { status: r.status, loginId: r.loginId } : { status: r.status };
}

export async function completePasswordReset(input: { token: unknown; password: string; confirmPassword: string }) {
  const hash = hashIfWellFormed(input.token);
  if (!hash) throw tokenError("invalid");
  const now = new Date();
  const info = await inspectPasswordResetDb(prisma, hash, now);
  if (info.status !== "valid") throw tokenError(info.status);
  if (input.password !== input.confirmPassword) throw new HttpError(400, "確認用のパスワードが一致しません");
  const policy = checkPassword(input.password, { loginId: info.loginId ?? "" });
  if (!policy.ok) throw new HttpError(400, policy.message);
  const code: CompleteResetCode = await completePasswordResetDb(prisma, { tokenHash: hash, now, passwordHash: await hashPassword(input.password) });
  if (code === "ok") return { ok: true as const };
  throw tokenError(code);
}

/** break-glass 試験用: 承認者の登録(DB管理ロール相当)と、依頼・署名・DB関数呼び出しの部品 */
import { randomBytes } from "node:crypto";
import { testPrisma as admin, batchPrisma } from "../testDb";
import { fingerprintOfSecret, generateApproverSecret, newRequest, signRequest, type RequestFile } from "../../scripts/lib/break-glass";

export type Approver = { id: string; secretHex: string; fingerprint: string };

export function makeApprover(id: string): Approver {
  return { id, ...generateApproverSecret() };
}

/** 管理ロール(testPrisma)だけが登録できる。app/batch からは不可(別の試験で確認) */
export async function registerApprover(a: Approver, active = true): Promise<void> {
  await admin.$executeRaw`INSERT INTO app_private.break_glass_approver (id, secret, fingerprint, active) VALUES (${a.id}, decode(${a.secretHex}, 'hex'), ${fingerprintOfSecret(a.secretHex)}, ${active})`;
}

export const sign = (req: RequestFile, ...as: Approver[]): RequestFile => as.reduce((r, a) => signRequest(r, a.id, a.secretHex), req);

type Base = { companyId: string; targetUserId: string; action?: "reset_two_factor" | "revoke_sessions"; reason?: string; ticket?: string; operator?: string };
export const mkRequest = (b: Base, now = new Date(), validityMinutes = 60): RequestFile =>
  newRequest({ action: "reset_two_factor", reason: "認証アプリの端末紛失により本人確認のうえ解除", ticket: "INC-1234", operator: "ops-1", ...b, validityMinutes }, now);

/** talmo_batch の接続で app_auth.break_glass_execute を呼ぶ(CLIと同じ12引数) */
export async function execute(req: RequestFile, approvals: { approverId: string; signature: string }[] = req.approvals) {
  const p = req.payload;
  const [a, b] = approvals;
  return batchPrisma.$queryRaw<{ id: string }[]>`
    SELECT app_auth.break_glass_execute(${p.companyId}, ${p.targetUserId}, ${p.action}, ${p.reason}, ${p.ticket}, ${p.operator}, ${p.nonce}, ${p.expiresAt},
      ${a?.approverId ?? ""}, ${a?.signature ?? ""}, ${b?.approverId ?? ""}, ${b?.signature ?? ""}) AS id`;
}

export const randomHex = (n = 32) => randomBytes(n).toString("hex");

export async function clearApprovers(): Promise<void> {
  await admin.$executeRaw`DELETE FROM app_private.break_glass_approver`;
}

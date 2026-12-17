/**
 * break-glass(二者承認の緊急解除)の依頼・署名・実行前確認の部品。画面・APIには存在しない。運用CLI(scripts/talmo-break-glass.ts)だけが使う。
 *
 * 承認の「検証」はDBが行う(SECURITY DEFINER の app_auth.break_glass_execute)。CLI側の確認は利用者への早期のエラー表示のためで、信頼の根拠ではない。
 *  - 信頼の起点: DB管理ロールだけが app_private.break_glass_approver に事前登録した、独立した承認者のHMAC秘密(各32バイト)。talmo_batch は読めない。
 *  - 承認: 承認者が自分の秘密で、正規化した依頼(法人・対象・操作・理由・チケット・実行者・nonce・期限)のHMAC-SHA256を作る。内容を変えると無効。
 *  - DBは、承認者2名の登録(未登録なら fail closed)・別人であること・HMACの一致・期限(最長24時間)・nonceの未使用を検証してから変更する。
 */
import { createHash, createHmac, randomBytes } from "node:crypto";

export const ACTIONS = ["reset_two_factor", "revoke_sessions"] as const;
export type BreakGlassAction = (typeof ACTIONS)[number];
export const MAX_VALIDITY_MS = 24 * 60 * 60 * 1000;
export const MIN_APPROVERS = 2;
const DOMAIN = "talmo-break-glass/v2";

export type Payload = { companyId: string; targetUserId: string; action: BreakGlassAction; reason: string; ticket: string; operator: string; nonce: string; expiresAt: string };
export type Approval = { approverId: string; signature: string };
export type RequestFile = { version: 2; payload: Payload; approvals: Approval[] };

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const APPROVER_ID_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;
const EXPIRES_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export function validatePayload(p: unknown, now = new Date()): string[] {
  const out: string[] = [];
  if (!p || typeof p !== "object") return ["依頼の形式が不正です"];
  const x = p as Record<string, unknown>;
  if (Object.keys(x).sort().join(",") !== "action,companyId,expiresAt,nonce,operator,reason,targetUserId,ticket") out.push("依頼の項目が想定と一致しません");
  if (typeof x.companyId !== "string" || !ID_RE.test(x.companyId)) out.push("companyId が不正です");
  if (typeof x.targetUserId !== "string" || !ID_RE.test(x.targetUserId)) out.push("targetUserId が不正です");
  if (!ACTIONS.includes(x.action as BreakGlassAction)) out.push(`action は ${ACTIONS.join(" / ")} のいずれかです`);
  if (typeof x.reason !== "string" || x.reason.length < 10 || x.reason.length > 500 || CONTROL.test(x.reason)) out.push("reason は10〜500文字(改行なし)で、状況・本人確認の方法を書いてください");
  if (typeof x.ticket !== "string" || !/^[A-Za-z0-9._#-]{3,64}$/.test(x.ticket)) out.push("ticket は3〜64文字(英数字と ._#-)のチケット番号です");
  if (typeof x.operator !== "string" || !/^[A-Za-z0-9._@-]{1,64}$/.test(x.operator)) out.push("operator(実行者の識別名)が不正です");
  if (typeof x.nonce !== "string" || !/^[0-9a-f]{32}$/.test(x.nonce)) out.push("nonce が不正です");
  const exp = typeof x.expiresAt === "string" && EXPIRES_RE.test(x.expiresAt) ? Date.parse(x.expiresAt) : NaN;
  if (!Number.isFinite(exp)) out.push("expiresAt が不正です(例 2026-12-17T10:00:00.000Z)");
  else if (exp <= now.getTime()) out.push("依頼の期限が切れています。新しい依頼を作ってください");
  else if (exp - now.getTime() > MAX_VALIDITY_MS + 60_000) out.push("依頼の期限が長すぎます(最長24時間)");
  return out;
}

/** DBの app_private.break_glass_canonical と同一の正規化(フィールドの順序・区切り・ドメイン文字列) */
export const canonicalRequest = (p: Payload): string =>
  [DOMAIN, p.companyId, p.targetUserId, p.action, p.reason, p.ticket, p.operator, p.nonce, p.expiresAt].join("\n");

export function newRequest(o: { companyId: string; targetUserId: string; action: BreakGlassAction; reason: string; ticket: string; operator: string; validityMinutes?: number }, now = new Date()): RequestFile {
  const minutes = o.validityMinutes ?? 60;
  const payload: Payload = {
    companyId: o.companyId, targetUserId: o.targetUserId, action: o.action, reason: o.reason.trim(), ticket: o.ticket, operator: o.operator,
    nonce: randomBytes(16).toString("hex"),
    expiresAt: new Date(now.getTime() + Math.min(minutes, 24 * 60) * 60_000).toISOString(),
  };
  const problems = validatePayload(payload, now);
  if (problems.length) throw new Error(problems.join(" / "));
  return { version: 2, payload, approvals: [] };
}

// ---- 承認者の秘密 ----
export const SECRET_RE = /^[0-9a-f]{64}$/;
export const fingerprintOfSecret = (secretHex: string): string => createHash("sha256").update(Buffer.from(secretHex, "hex")).digest("hex");

export function generateApproverSecret(): { secretHex: string; fingerprint: string } {
  const secretHex = randomBytes(32).toString("hex");
  return { secretHex, fingerprint: fingerprintOfSecret(secretHex) };
}

export const hmacHex = (secretHex: string, p: Payload): string => createHmac("sha256", Buffer.from(secretHex, "hex")).update(canonicalRequest(p), "utf8").digest("hex");

export function signRequest(req: RequestFile, approverId: string, secretHex: string): RequestFile {
  if (!APPROVER_ID_RE.test(approverId)) throw new Error("承認者ID(英小文字・数字・ハイフンの3〜32文字)が不正です");
  if (!SECRET_RE.test(secretHex)) throw new Error("承認者の秘密の形式が不正です(64桁の16進)");
  const approvals = req.approvals.filter((a) => a.approverId !== approverId).concat({ approverId, signature: hmacHex(secretHex, req.payload) });
  return { ...req, approvals };
}

export const confirmationFor = (targetUserId: string): string => `BREAK-GLASS ${targetUserId}`;

export type ExecuteGuardInput = {
  req: RequestFile;
  flags: { execute: boolean; allowProduction: boolean; targetUser?: string; reason?: string; ticket?: string; confirm?: string; operator?: string };
  production: boolean;
  now?: Date;
};

/**
 * 実行前の形式・フラグの確認(DBには触れない純粋関数。署名の正否・承認者の登録はDBが検証する)。
 * 返す approvals は、別々の承認者ID2つ(形式が正しいもの)。
 */
export function guardExecution(i: ExecuteGuardInput): { ok: true; dryRun: boolean; approvals: [Approval, Approval] } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const { req, flags } = i;
  if (req?.version !== 2) problems.push("依頼ファイルの版が不正です");
  problems.push(...validatePayload(req?.payload, i.now));
  if (problems.length) return { ok: false, problems };
  const p = req.payload;
  if (!flags.operator || flags.operator !== p.operator) problems.push("--operator が、承認された依頼の実行者と一致しません");
  if (!flags.targetUser) problems.push("--target-user が必要です");
  else if (flags.targetUser !== p.targetUserId) problems.push("--target-user が承認された依頼の対象と一致しません");
  if (!flags.reason) problems.push("--reason が必要です");
  else if (flags.reason.trim() !== p.reason) problems.push("--reason が承認された依頼の理由と一致しません");
  if (!flags.ticket) problems.push("--ticket が必要です");
  else if (flags.ticket !== p.ticket) problems.push("--ticket が承認された依頼のチケットと一致しません");
  if (flags.execute) {
    if (flags.confirm !== confirmationFor(p.targetUserId)) problems.push(`--confirm に「${confirmationFor(p.targetUserId)}」を指定してください`);
    if (i.production && !flags.allowProduction) problems.push("本番(または本番相当の接続先)では --allow-production が必要です");
  }
  const seen = new Map<string, Approval>();
  for (const a of req.approvals ?? []) {
    if (typeof a?.approverId === "string" && APPROVER_ID_RE.test(a.approverId) && typeof a?.signature === "string" && /^[0-9a-f]{64}$/.test(a.signature)) seen.set(a.approverId, a);
  }
  if (seen.size < MIN_APPROVERS) problems.push(`別々の承認者${MIN_APPROVERS}名の承認が必要です(現在 ${seen.size}名)`);
  if (problems.length) return { ok: false, problems };
  const [a, b] = [...seen.values()].sort((x, y) => (x.approverId < y.approverId ? -1 : 1));
  return { ok: true, dryRun: !flags.execute, approvals: [a, b] };
}

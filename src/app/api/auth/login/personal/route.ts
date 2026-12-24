import type { NextRequest } from "next/server";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { prisma } from "@/lib/db";
import { findTenantUserByLogin } from "@/lib/talmo/authz";
import { verifyPassword } from "@/lib/auth/password";
import { createSession, credentialFingerprint, newSessionId } from "@/lib/auth/session";
import { recordAuditLog } from "@/lib/audit";
import { isEligiblePersonalUser } from "@/lib/talmo/personalScope";

export const dynamic = "force-dynamic";

const LoginSchema = z.object({
  loginId: z.string().min(1).max(200),
  password: z.string().min(1).max(500),
});

const loginIdTag = (folded: string) => createHmac("sha256", process.env.SESSION_SECRET ?? "").update(`login-id:${folded}`).digest("hex").slice(0, 16);

/**
 * 「従業員としてログイン」: 店長が、自分のシフト・希望・打刻だけをパスワードのみで使う入口(通常のログインとは別。明示的に選んだときだけ)。
 *  - 対象は、DBの現在値で「有効な店長・同じ法人の在籍中の従業員に紐付き」の利用者だけ。それ以外(通常の従業員・給与担当・旧管理者)は、
 *    パスワードが正しくても発行しない(従業員に2FAが登録されていても、ここで回避できない)。
 *  - 発行するのは個人の範囲(scope=personal)のセッション。役割は店長のまま、店長・給与の業務・本人情報・アカウント・2FAには使えない。
 *  - 第二要素の登録・状態は変更しない。店長・給与の業務は、通常のログイン(パスワード+2FA)が必要。
 *  - 同一オリジン確認・IP/ログインIDごとの上限は通常のログインと同じ名前(同じ上限を共有する)。
 */
export async function POST(request: NextRequest) {
  try {
    return await handle(request);
  } catch (e) {
    return fail(e);
  }
}

async function handle(request: NextRequest) {
  guardPublic(request, "login", 20);
  const parsed = LoginSchema.safeParse(await readJson(request));
  if (!parsed.success) return json({ error: "ログインIDとパスワードを入力してください" }, 400);

  const { loginId, password } = parsed.data;
  const folded = loginId.normalize("NFKC").trim().toLowerCase();
  limitBy(folded, "login-id", 10);

  // TALMOの利用者だけ(旧管理者は対象外)。タイミングが変わらないよう、いない場合もダミーのハッシュで検証する
  const user = (await findTenantUserByLogin(prisma, loginId)) ?? (folded !== loginId ? await findTenantUserByLogin(prisma, folded) : null);
  const dummyHash = "$2a$12$CwTycUXWue0Thq9StjUM0uJ8xO5cLqf5f7L1M9G1o8QwvXK1nS3vG";
  const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash);
  if (!user || !ok || !user.isActive) {
    await recordAuditLog({ action: "login_failed", detail: `loginIdTag=${loginIdTag(folded)}` });
    return json({ error: "ログインIDまたはパスワードが正しくありません" }, 401);
  }

  // パスワードは正しいが、この入口の対象ではない(店長でない・従業員に紐付いていない)
  if (!(await isEligiblePersonalUser(prisma, user))) {
    await recordAuditLog({ userId: user.id, action: "login_personal_denied" });
    return json({ error: "この入口は、従業員として個人のシフト・打刻を使う店長用です。通常のログインをご利用ください" }, 403);
  }

  await createSession({
    userId: user.id,
    loginId: user.loginId,
    name: user.name,
    role: user.role, // 実際の役割(店長)を保持。権限はDBの現在値と個人の範囲の許可リストで決まる
    credentialVersion: await credentialFingerprint(user.passwordHash),
    sessionVersion: user.sessionVersion,
    twoFactorVersion: user.twoFactorVersion,
    tf: false, // パスワードのみ: 第二要素の確認済みを表さない
    stepUpAt: null,
    authAt: Math.floor(Date.now() / 1000),
    scope: "personal",
    sid: newSessionId(), // 署名済みの識別子だけ(権限は与えない。個人の範囲は通常の入口・パスキーAPIでは常に未ログイン扱い)
  });
  await recordAuditLog({ userId: user.id, action: "login_personal" });
  return json({ ok: true, next: "/talmo/employee" });
}

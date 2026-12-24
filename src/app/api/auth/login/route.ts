import type { NextRequest } from "next/server";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { prisma } from "@/lib/db";
import { findTenantUserByLogin } from "@/lib/talmo/authz";
import { verifyPassword } from "@/lib/auth/password";
import { createSession, credentialFingerprint, newSessionId } from "@/lib/auth/session";
import { recordAuditLog } from "@/lib/audit";
import { requiresTwoFactor } from "@/lib/auth/twoFactorPolicy";

export const dynamic = "force-dynamic";

const LoginSchema = z.object({
  loginId: z.string().min(1).max(200),
  password: z.string().min(1).max(500),
});

/** 失敗の監査に残すログインIDの識別子。生のIDは残さない(HMAC。SESSION_SECRETで鍵付けし、推測による逆引きを防ぐ) */
const loginIdTag = (folded: string) => createHmac("sha256", process.env.SESSION_SECRET ?? "").update(`login-id:${folded}`).digest("hex").slice(0, 16);

export async function POST(request: NextRequest) {
  try {
    return await handle(request);
  } catch (e) {
    return fail(e);
  }
}

async function handle(request: NextRequest) {
  // 同一オリジン確認 + IPごと(1分20回)・全体の上限。本文は4096バイトまで
  guardPublic(request, "login", 20);
  const body = await readJson(request);

  const parsed = LoginSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: "ログインIDとパスワードを入力してください" }, 400);
  }

  const { loginId, password } = parsed.data;
  // ログインID(正規化・ハッシュ化したキー)ごとの上限: 1分10回。存在するIDかどうかにかかわらず同じ数え方・同じ応答(列挙できない)
  const folded0 = loginId.normalize("NFKC").trim().toLowerCase();
  limitBy(folded0, "login-id", 10);

  // TALMOの利用者(法人あり。DBの認証用関数で1件だけ引く)→ 旧給与アプリの管理者(legacy schema)の順に探す。
  // loginId は両者を通して一意(DBのトリガーが重複を拒否する)
  // 招待登録のIDは小文字に正規化して保存するため、完全一致で見つからないときだけ、正規化した形(NFKC・前後の空白除去・小文字)でも探す
  const folded = loginId.normalize("NFKC").trim().toLowerCase();
  const user =
    (await findTenantUserByLogin(prisma, loginId)) ??
    (await prisma.legacyUser.findUnique({ where: { loginId } })) ??
    (folded !== loginId ? await findTenantUserByLogin(prisma, folded) : null);

  // ユーザーが存在しない場合もタイミング攻撃対策のため同様の処理時間になるよう検証を行う
  const dummyHash = "$2a$12$CwTycUXWue0Thq9StjUM0uJ8xO5cLqf5f7L1M9G1o8QwvXK1nS3vG";
  const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash);

  if (!user || !ok || !user.isActive) {
    await recordAuditLog({
      action: "login_failed",
      detail: `loginIdTag=${loginIdTag(folded0)}`,
    });
    return json({ error: "ログインIDまたはパスワードが正しくありません" }, 401);
  }

  // 2FA: 登録済み(または店長・給与担当で必須)なら、第二要素を確認するまで「2FA未完了」のセッション(短命・設定/検証以外は使えない)。
  // パスワードが正しいと確認できた後にだけ分岐するため、ログインIDの存在や2FAの有無は未認証の相手に分からない。旧管理者(legacy)は対象外
  const tenant = "twoFactorEnabled" in user ? user : null;
  const enabled = tenant?.twoFactorEnabled === true;
  const mustSetUp = tenant !== null && !enabled && requiresTwoFactor(tenant.role);
  await createSession({
    userId: user.id,
    loginId: user.loginId,
    name: user.name,
    role: user.role,
    credentialVersion: await credentialFingerprint(user.passwordHash),
    sessionVersion: tenant?.sessionVersion ?? 0,
    twoFactorVersion: tenant?.twoFactorVersion ?? 0,
    tf: !enabled && !mustSetUp,
    stepUpAt: null,
    authAt: Math.floor(Date.now() / 1000),
    sid: newSessionId(),
  });

  // 第二要素が必要な利用者は、パスワードの確認だけでは「ログイン完了」としない(完了は two_factor_verified として別に残る)
  await recordAuditLog({
    userId: user.id,
    action: enabled || mustSetUp ? "login_password_verified" : "login",
  });

  return json({ ok: true, next: enabled ? "/login/two-factor" : mustSetUp ? "/account/two-factor" : "/" });
}

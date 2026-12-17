import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { findTenantUserById } from "@/lib/talmo/authz";
import { withTenant } from "@/lib/talmo/tenantContext";
import { requireApiSession } from "@/lib/auth/apiAuth";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { checkPassword } from "@/lib/auth/passwordPolicy";
import { checkRateLimit } from "@/lib/talmo/rateLimit";
import { deleteSession } from "@/lib/auth/session";
import { recordAuditLog } from "@/lib/audit";
import { BODY_LIMITS, BodyLimitError, readJsonBody } from "@/lib/http/bodyLimit";

const ChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1),
    // 長さ・推測されやすさは下で passwordPolicy(初期登録・再設定と同じ方針)により判定する。現在のパスワードは旧方針(短いもの)でも受け付ける
    newPassword: z.string().min(1, "新しいパスワードを入力してください").max(500),
    confirmPassword: z.string().min(1),
  })
  .refine((value) => value.newPassword === value.confirmPassword, {
    message: "新しいパスワードが一致しません",
    path: ["confirmPassword"],
  });

export async function POST(request: Request) {
  const auth = await requireApiSession();
  if ("error" in auth) return auth.error;

  let body: unknown;
  try {
    body = await readJsonBody(request, BODY_LIMITS.passwordChange);
  } catch (e) {
    if (e instanceof BodyLimitError) return NextResponse.json({ error: e.message }, { status: 413 });
    return NextResponse.json({ error: "リクエストの形式が不正です" }, { status: 400 });
  }

  const parsed = ChangePasswordSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "入力内容を確認してください" },
      { status: 400 }
    );
  }

  try {
    checkRateLimit(auth.session.userId, "change-password", 10);
  } catch {
    return NextResponse.json({ error: "操作が多すぎます。しばらく待ってからお試しください" }, { status: 429 });
  }
  const isLegacy = auth.session.role === "admin";
  const user = isLegacy
    ? await prisma.legacyUser.findUnique({ where: { id: auth.session.userId } })
    : await findTenantUserById(prisma, auth.session.userId);
  if (!user?.isActive) {
    return NextResponse.json({ error: "認証が必要です" }, { status: 401 });
  }

  const currentPasswordValid = await verifyPassword(parsed.data.currentPassword, user.passwordHash);
  if (!currentPasswordValid) {
    return NextResponse.json({ error: "現在のパスワードが正しくありません" }, { status: 400 });
  }

  // 初期登録・パスワード再設定と同じ方針(12文字以上・よく使われる/連番/ID・氏名を含むものは不可)。既存の短いパスワードでのログインは妨げない
  const policy = checkPassword(parsed.data.newPassword, { loginId: user.loginId, names: [user.name] });
  if (!policy.ok) return NextResponse.json({ error: policy.message }, { status: 400 });

  const sameAsCurrent = await verifyPassword(parsed.data.newPassword, user.passwordHash);
  if (sameAsCurrent) {
    return NextResponse.json({ error: "現在と異なるパスワードを設定してください" }, { status: 400 });
  }

  const passwordHash = await hashPassword(parsed.data.newPassword);
  if (isLegacy) {
    await prisma.legacyUser.update({ where: { id: user.id }, data: { passwordHash } });
  } else {
    const { id: userId, companyId } = user as { id: string; companyId: string };
    await withTenant(prisma, { companyId, userId }, (tx) => tx.user.update({ where: { id: userId }, data: { passwordHash } }));
  }
  await recordAuditLog({ userId: user.id, action: "password_change" });
  await deleteSession();

  return NextResponse.json({ ok: true });
}

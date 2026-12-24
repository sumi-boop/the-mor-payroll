import { redirect } from "next/navigation";
import { verifyPartialSession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { hasUsablePasskey } from "@/lib/auth/passkey";
import { TwoFactorVerifyForm } from "./verify-form";

export const dynamic = "force-dynamic";

export default async function TwoFactorLoginPage() {
  const v = await verifyPartialSession();
  if (v.state === "ok") redirect(homePathFor(v.session.role));
  if (v.state === "setup_required") redirect("/account/two-factor");
  // パスキーを既定にするのは、登録があり、かつサーバーがパスキーを使える設定のとき。それ以外は従来のTOTP(登録があれば)
  const passkey = v.passkeyCount > 0 && v.companyId !== null && (await hasUsablePasskey({ userId: v.session.userId, companyId: v.companyId, role: v.session.role }));
  return (
    <div className="flex flex-1 items-center justify-center bg-background p-4 sm:p-6">
      <div className="w-full max-w-sm rounded-lg border border-border bg-card p-6 sm:p-8">
        <div className="mb-5 text-center">
          <h1 className="text-xl font-bold text-primary">2段階認証</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {passkey ? "パスワードの確認ができました。次に、パスキーで本人確認をしてください。" : "パスワードの確認ができました。次に、認証アプリに表示されている6桁のコードを入力してください。"}
          </p>
        </div>
        {v.passkeyCount > 0 && !passkey && !v.totpEnabled && (
          <p className="mb-4 rounded-md border border-border p-3 text-sm text-error-text" role="alert">パスキーは現在利用できません。管理者に連絡してください。</p>
        )}
        <TwoFactorVerifyForm canRememberDevice={v.session.role === "employee"} passkey={passkey} totp={v.totpEnabled} />
      </div>
    </div>
  );
}

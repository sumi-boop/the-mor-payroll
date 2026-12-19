import { redirect } from "next/navigation";
import { verifyPartialSession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { TwoFactorVerifyForm } from "./verify-form";

export const dynamic = "force-dynamic";

export default async function TwoFactorLoginPage() {
  const v = await verifyPartialSession();
  if (v.state === "ok") redirect(homePathFor(v.session.role));
  if (v.state === "setup_required") redirect("/account/two-factor");
  return (
    <div className="flex flex-1 items-center justify-center bg-background p-4 sm:p-6">
      <div className="w-full max-w-sm rounded-lg border border-border bg-card p-6 sm:p-8">
        <div className="mb-5 text-center">
          <h1 className="text-xl font-bold text-primary">2段階認証</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            パスワードの確認ができました。次に、認証アプリに表示されている6桁のコードを入力してください。
          </p>
        </div>
        <TwoFactorVerifyForm canRememberDevice={v.session.role === "employee"} />
      </div>
    </div>
  );
}

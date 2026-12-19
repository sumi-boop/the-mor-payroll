import Link from "next/link";
import { hasTrustedDeviceCookie } from "@/lib/auth/trustedDevice";
import { safeRelativeNext } from "@/lib/auth/safeNext";
import { LoginForm } from "./login-form";
import { Alert, AlertDescription } from "@/components/ui/alert";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ passwordChanged?: string; registered?: string; next?: string }>;
}) {
  const sp = await searchParams;
  // 端末保持のCookieがあるときだけ、画面側で自動復旧を試みる(Cookieの中身は読まない。成否はAPIが決める)。
  // パスワード変更直後・登録直後は、自動復旧せず新しいログインを促す
  const tryRestore = sp.passwordChanged !== "1" && sp.registered !== "1" && (await hasTrustedDeviceCookie());
  const next = safeRelativeNext(sp.next) ?? undefined;
  return (
    <div className="flex flex-1 items-center justify-center bg-background p-6">
      <div className="w-full max-w-sm rounded-lg border border-border bg-card p-8">
        <div className="mb-6 text-center">
          <h1 className="text-xl font-bold text-primary">TALMO</h1>
          <p className="mt-1 text-sm text-muted-foreground">給与明細自動作成システム</p>
        </div>
        {sp.passwordChanged === "1" && (
          <Alert variant="success" className="mb-4">
            <AlertDescription>パスワードを変更しました。新しいパスワードでログインしてください。</AlertDescription>
          </Alert>
        )}
        {sp.registered === "1" && (
          <Alert variant="success" className="mb-4">
            <AlertDescription>登録が完了しました。設定したログインIDとパスワードでログインしてください。</AlertDescription>
          </Alert>
        )}
        <LoginForm tryRestore={tryRestore} next={next} />
        <p className="mt-4 text-center text-sm">
          <Link href="/forgot-password" className="text-primary underline">パスワードをお忘れの方</Link>
        </p>
      </div>
    </div>
  );
}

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
    <div className="flex flex-1 justify-center bg-background px-5 pt-[calc(3rem+env(safe-area-inset-top))] pb-8 sm:items-center sm:py-8">
      <div className="w-full max-w-sm">
        <div className="mb-7">
          <h1 className="text-3xl font-bold tracking-wide text-primary">TALMO</h1>
          <p className="mt-1 text-sm text-muted-foreground">シフト・勤怠・給与</p>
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
        <p className="mt-3 text-center text-sm">
          <Link href="/forgot-password" className="inline-flex min-h-11 items-center text-primary underline">パスワードをお忘れの方</Link>
        </p>
      </div>
    </div>
  );
}

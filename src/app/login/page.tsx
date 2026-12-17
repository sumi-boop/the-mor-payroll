import Link from "next/link";
import { LoginForm } from "./login-form";
import { Alert, AlertDescription } from "@/components/ui/alert";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ passwordChanged?: string; registered?: string }>;
}) {
  const sp = await searchParams;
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
        <LoginForm />
        <p className="mt-4 text-center text-sm">
          <Link href="/forgot-password" className="text-primary underline">パスワードをお忘れの方</Link>
        </p>
      </div>
    </div>
  );
}

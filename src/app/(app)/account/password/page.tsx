import { PasswordChangeForm } from "./password-change-form";

export default function PasswordChangePage() {
  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-4">
      <div>
        <h1 className="text-xl font-bold text-primary">パスワード変更</h1>
        <p className="text-sm text-muted-foreground">
          変更後はすべての端末で再ログインが必要です。12文字以上の推測されにくいパスワードを設定してください。
        </p>
      </div>
      <PasswordChangeForm />
    </div>
  );
}

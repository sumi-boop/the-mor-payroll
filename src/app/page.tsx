import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";

export default async function RootPage() {
  // 未ログインは /login、2FA未完了は検証/設定のページへ(verifySession がリダイレクトする)
  const session = await verifySession();
  redirect(homePathFor(session.role));
}

import { redirect } from "next/navigation";
import { verifyPersonalAwareSession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { PunchConfirm } from "./punch-confirm";

// QRのリンク(https://…/talmo/punch#t=<トークン>)の着地ページ。未ログインは proxy がログインへ送る(ログイン後はもう一度QRを読み取る)。
export default async function PunchPage() {
  const { session } = await verifyPersonalAwareSession();
  if (session.role !== "employee" && session.role !== "manager") redirect(homePathFor(session.role));
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-3">
      <h1 className="text-xl font-bold text-primary">打刻</h1>
      <PunchConfirm />
    </div>
  );
}

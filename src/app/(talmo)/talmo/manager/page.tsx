import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { ManagerApp } from "./manager-app";

export default async function ManagerPage() {
  const session = await verifySession();
  if (session.role !== "manager") redirect(homePathFor(session.role));
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-xl font-bold text-primary">店長メニュー</h1>
      <ManagerApp />
    </div>
  );
}

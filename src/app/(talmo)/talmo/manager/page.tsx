import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { ManagerApp } from "./manager-app";

export default async function ManagerPage() {
  const session = await verifySession();
  if (session.role !== "manager") redirect(homePathFor(session.role));
  return (
    <div className="talmo-sidebar grid min-w-0 gap-y-3 md:gap-y-5 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-x-6">
      <h1 className="sr-only text-[1.65rem] leading-tight font-semibold tracking-tight md:not-sr-only sm:text-3xl lg:col-start-2 lg:row-start-1">店舗管理</h1>
      <ManagerApp />
    </div>
  );
}

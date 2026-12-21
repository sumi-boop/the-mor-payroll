import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { PayrollApp } from "./payroll-app";

export default async function PayrollPage() {
  const session = await verifySession();
  if (session.role !== "payroll") redirect(homePathFor(session.role));
  return (
    <div className="talmo-sidebar grid min-w-0 gap-y-5 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-x-6">
      <h1 className="text-[1.65rem] leading-tight font-semibold tracking-tight sm:text-3xl lg:col-start-2 lg:row-start-1">給与管理</h1>
      <PayrollApp />
    </div>
  );
}

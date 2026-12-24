import { redirect } from "next/navigation";
import { verifySessionAccess } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { PayrollApp } from "./payroll-app";

export default async function PayrollPage() {
  const { session, payrollAccess } = await verifySessionAccess();
  // 給与担当、または明示付与のある店長(役割は店長のまま)。それ以外は従来どおり自分のホームへ
  const grantedManager = session.role === "manager" && payrollAccess;
  if (session.role !== "payroll" && !grantedManager) redirect(homePathFor(session.role));
  return (
    <div className="talmo-sidebar grid min-w-0 gap-y-5 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-x-6">
      <h1 className="text-[1.65rem] leading-tight font-semibold tracking-tight sm:text-3xl lg:col-start-2 lg:row-start-1">給与管理</h1>
      <PayrollApp grantedManager={grantedManager} />
    </div>
  );
}

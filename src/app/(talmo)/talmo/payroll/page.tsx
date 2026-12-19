import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { PayrollApp } from "./payroll-app";

export default async function PayrollPage() {
  const session = await verifySession();
  if (session.role !== "payroll") redirect(homePathFor(session.role));
  return (
    <div className="flex min-w-0 flex-col gap-5 sm:gap-6">
      <h1 className="text-[1.65rem] leading-tight font-semibold tracking-tight sm:text-3xl">給与管理</h1>
      <PayrollApp />
    </div>
  );
}

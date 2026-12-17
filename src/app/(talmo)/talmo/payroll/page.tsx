import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { PayrollApp } from "./payroll-app";

export default async function PayrollPage() {
  const session = await verifySession();
  if (session.role !== "payroll") redirect(homePathFor(session.role));
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-xl font-bold text-primary">給与メニュー</h1>
      <PayrollApp />
    </div>
  );
}

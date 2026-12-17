import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { EmployeeApp } from "./employee-app";

export default async function EmployeePage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab } = await searchParams;
  const session = await verifySession();
  if (session.role !== "employee" && session.role !== "manager") redirect(homePathFor(session.role));
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-xl font-bold text-primary">従業員メニュー</h1>
      <EmployeeApp defaultTab={tab} />
    </div>
  );
}

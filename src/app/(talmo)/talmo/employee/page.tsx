import { redirect } from "next/navigation";
import { verifyPersonalAwareSession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { EmployeeApp } from "./employee-app";

export default async function EmployeePage() {
  const { session, personal } = await verifyPersonalAwareSession();
  if (session.role !== "employee" && session.role !== "manager") redirect(homePathFor(session.role));
  return (
    <div className="talmo-sidebar mx-auto grid w-full min-w-0 max-w-3xl gap-y-4 sm:gap-y-5 lg:max-w-none lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-x-6">
      <h1 className="text-[1.65rem] leading-tight font-semibold tracking-tight sm:text-3xl lg:col-start-2 lg:row-start-1">個人ページ</h1>
      <EmployeeApp personal={personal} />
    </div>
  );
}

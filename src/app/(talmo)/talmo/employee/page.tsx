import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { EmployeeApp } from "./employee-app";

export default async function EmployeePage() {
  const session = await verifySession();
  if (session.role !== "employee" && session.role !== "manager") redirect(homePathFor(session.role));
  return (
    <div className="talmo-employee mx-auto flex w-full max-w-3xl flex-col gap-4 sm:gap-5">
      <h1 className="text-[1.65rem] leading-tight font-bold tracking-tight sm:text-3xl">個人ページ</h1>
      <EmployeeApp />
    </div>
  );
}

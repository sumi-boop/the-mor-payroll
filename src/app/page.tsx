import { redirect } from "next/navigation";
import { getOptionalSession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";

export default async function RootPage() {
  const session = await getOptionalSession();
  redirect(session ? homePathFor(session.role) : "/login");
}

import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { TalmoHeader } from "./talmo/talmo-header";
import { StepUpHost } from "./talmo/step-up-host";

const ROLE_LABEL: Record<string, string> = { employee: "従業員", manager: "店長", payroll: "給与担当" };

export default async function TalmoLayout({ children }: { children: React.ReactNode }) {
  const session = await verifySession();
  if (!ROLE_LABEL[session.role]) redirect(homePathFor(session.role));
  return (
    <div className="flex min-h-full flex-1 flex-col">
      <TalmoHeader userName={session.name} role={session.role} roleLabel={ROLE_LABEL[session.role]} />
      <StepUpHost />
      <main id="main" className="mx-auto w-full max-w-5xl flex-1 px-3 py-4 sm:px-4">
        {children}
      </main>
      <footer className="border-t border-border bg-card px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] text-center text-xs text-muted-foreground">
        TALMO 先行試験版(架空データ・試験環境)
      </footer>
    </div>
  );
}

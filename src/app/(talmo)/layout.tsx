import { redirect } from "next/navigation";
import { verifyPersonalAwareSession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { TalmoHeader } from "./talmo/talmo-header";
import { StepUpHost } from "./talmo/step-up-host";

const ROLE_LABEL: Record<string, string> = { employee: "従業員", manager: "店長", payroll: "給与担当" };

export default async function TalmoLayout({ children }: { children: React.ReactNode }) {
  // 個人セッション(「従業員としてログイン」)は、店長のままでも従業員の見た目・導線だけにする(権限の制限はサーバー側)
  const { session, personal, payrollAccess } = await verifyPersonalAwareSession();
  if (!ROLE_LABEL[session.role]) redirect(homePathFor(session.role));
  const preview = process.env.TALMO_ENV !== "production" && process.env.NODE_ENV !== "production";
  return (
    <div className="talmo-workspace group/talmo flex min-h-full flex-1 flex-col">
      <TalmoHeader userName={session.name} role={personal ? "employee" : session.role} roleLabel={personal ? "従業員として利用中" : ROLE_LABEL[session.role]} payrollAccess={!personal && payrollAccess} personal={personal} />
      <StepUpHost />
      <main id="main" className="mx-auto w-full min-w-0 max-w-6xl flex-1 px-4 py-5 sm:px-8 sm:py-8 lg:group-has-[.talmo-sidebar]/talmo:max-w-none">
        {children}
      </main>
      {preview && (
        <footer className="px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] text-center text-xs text-muted-foreground">
          TALMO 試験環境
        </footer>
      )}
    </div>
  );
}

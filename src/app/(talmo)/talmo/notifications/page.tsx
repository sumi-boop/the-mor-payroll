import { verifySession } from "@/lib/auth/dal";
import { NotificationsPanel } from "./notifications-panel";

export default async function NotificationsPage() {
  await verifySession();
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-xl font-bold text-primary">お知らせ</h1>
      <NotificationsPanel />
    </div>
  );
}

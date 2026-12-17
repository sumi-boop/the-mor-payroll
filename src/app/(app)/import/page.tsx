import { ImportWizard } from "./import-wizard";
import { resolveTargetMonth } from "@/lib/targetMonth.server";

export default async function ImportPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string }>;
}) {
  const sp = await searchParams;
  const targetMonth = await resolveTargetMonth(sp.month);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-xl font-bold text-primary">CSV取込</h1>
        <p className="text-sm text-muted-foreground">
          人件費CSVをアップロードして、従業員ごとの勤怠・支給データを取り込みます。
        </p>
      </div>
      <ImportWizard initialMonth={targetMonth} />
    </div>
  );
}

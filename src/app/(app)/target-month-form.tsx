"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { rememberTargetMonth } from "@/lib/targetMonth";

export function TargetMonthForm({ targetMonth }: { targetMonth: string }) {
  const router = useRouter();

  return (
    <form
      className="flex w-full items-end gap-2 sm:w-auto"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const month = String(form.get("month") ?? "");
        rememberTargetMonth(month);
        router.push(`/dashboard?month=${encodeURIComponent(month)}`);
      }}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-none">
        <label htmlFor="dashboard-target-month" className="text-sm font-medium">
          対象年月
        </label>
        <Input
          id="dashboard-target-month"
          type="month"
          name="month"
          defaultValue={targetMonth}
          className="w-full sm:w-48"
        />
      </div>
      <Button type="submit" variant="outline">
        表示
      </Button>
    </form>
  );
}

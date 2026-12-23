"use client";

import { Button } from "@/components/ui/button";
import { StateBadge, dayLabel } from "../kit";
import type { LegalHolidays } from "./use-legal-holidays";

/**
 * シフト表のスタッフ行の法定休日。勤務のない行には「法定休日にする」を出し、指定済みなら(勤務があっても)ラベルと取り消しを出す。
 * 希望の有無では出し分けない。休日は店長が押した日だけに付く。書き込み中・権限がない・読み込み前は押せない/出さない。
 */
export function HolidayRowAction({ holidays, employeeId, name, date, hasShift, className = "" }: {
  holidays: LegalHolidays | undefined;
  employeeId: string;
  name: string;
  date: string;
  hasShift: boolean;
  className?: string;
}) {
  if (!holidays?.ready || !holidays.isMember(employeeId)) return null;
  const marked = holidays.isMarked(employeeId, date);
  if (!marked && hasShift) return null;
  const editable = holidays.canEdit(employeeId);
  const label = `${name}の${dayLabel(date)}`;
  return (
    <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${className}`} data-testid="holiday-row-action">
      {marked ? (
        <>
          <StateBadge kind="warn">法定休日</StateBadge>
          {editable && (
            <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2 text-xs md:min-h-9" disabled={holidays.busy}
              aria-label={`${label}の法定休日を取り消す`}
              onClick={() => void holidays.set({ employeeId, name, date, legal: false, from: "row" })}>取り消す</Button>
          )}
        </>
      ) : editable ? (
        <Button type="button" variant="outline" size="sm" className="min-h-11 px-2 text-xs md:min-h-9" disabled={holidays.busy}
          aria-label={`${label}を法定休日にする`} data-testid="holiday-mark"
          onClick={() => void holidays.set({ employeeId, name, date, legal: true, from: "row" })}>法定休日にする</Button>
      ) : null}
    </div>
  );
}

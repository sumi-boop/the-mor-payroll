import { slotPunchLabels, type SlotEdit } from "@/lib/talmo/slotPunch";
import { hhmm, jstDay } from "./kit";

function timestamp(iso: string) {
  return `${jstDay(iso)} ${hhmm(iso)}`;
}

export function SlotPunchDetails({ edit }: { edit: SlotEdit }) {
  return (
    <div className="mt-1 text-xs">
      <p className="font-medium">勤務枠 {timestamp(edit.startAt)}〜{timestamp(edit.endAt)}</p>
      <ul className="mt-1 space-y-1">
        {edit.edits.map((line, index) => <li key={index}>{slotPunchLabels[line.type]} {line.previousAt ? `${timestamp(line.previousAt)} → ` : "追加 "}{timestamp(line.occurredAt)}</li>)}
      </ul>
    </div>
  );
}

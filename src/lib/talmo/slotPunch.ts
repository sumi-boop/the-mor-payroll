import { z } from "zod";

export const slotPunchTypes = ["clock_in", "break_start", "break_end", "clock_out"] as const;
export type SlotPunchType = (typeof slotPunchTypes)[number];

export const slotPunchLabels: Record<SlotPunchType, string> = {
  clock_in: "出勤", break_start: "休憩開始", break_end: "休憩終了", clock_out: "退勤",
};

const timeIso = z.iso.datetime();
export const slotEditSchema = z.object({
  startAt: timeIso,
  endAt: timeIso,
  edits: z.array(z.object({
    type: z.enum(slotPunchTypes),
    occurredAt: timeIso,
    replaces: z.string().min(1).max(128).nullable(),
    previousAt: timeIso.nullable(),
  })).min(1).max(8),
});
export type SlotEdit = z.infer<typeof slotEditSchema>;

export type PunchEvent = { id?: string; type: string; occurredAt: Date; workDate: string; storeId?: string; shiftSlotId?: string };
export type SlotCorrection = {
  id?: string; status: string; workDate: string; storeId: string;
  shiftSlotId?: string | null; slotEdits?: unknown; decidedAt?: Date | null; createdAt: Date;
};

export function readSlotEdit(value: unknown): SlotEdit | null {
  const parsed = slotEditSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const tieOrder: Record<string, number> = { break_end: 0, clock_out: 1, clock_in: 2, break_start: 3 };
export function comparePunches(a: PunchEvent, b: PunchEvent) {
  return a.occurredAt.getTime() - b.occurredAt.getTime() || (tieOrder[a.type] ?? 4) - (tieOrder[b.type] ?? 4);
}

/** 承認順で適用し、生の打刻を変更せずに勤怠・打刻状態の元となるイベント列を返す。 */
export function effectivePunches(events: PunchEvent[], corrections: SlotCorrection[]): PunchEvent[] {
  let punches = [...events];
  const approved = corrections.filter((c) => c.status === "approved" && c.shiftSlotId && c.id);
  approved.sort((a, b) => (a.decidedAt ?? a.createdAt).getTime() - (b.decidedAt ?? b.createdAt).getTime()
    || a.createdAt.getTime() - b.createdAt.getTime() || (a.id ?? "").localeCompare(b.id ?? ""));
  for (const correction of approved) {
    const edit = readSlotEdit(correction.slotEdits);
    if (!edit) continue;
    const replaced = new Set(edit.edits.flatMap((e) => e.replaces ? [e.replaces] : []));
    punches = punches.filter((event) => !event.id || !replaced.has(event.id));
    punches.push(...edit.edits.map((e, index) => ({
      id: `correction-${correction.id}-${index}`, type: e.type, occurredAt: new Date(e.occurredAt),
      workDate: correction.workDate, storeId: correction.storeId, shiftSlotId: correction.shiftSlotId ?? undefined,
    })));
  }
  return punches.sort(comparePunches);
}

/** 追加や置換で打刻の順序が崩れた日は、未確認として扱う。 */
export function punchOrderProblems(punches: PunchEvent[]) {
  let state: "off" | "work" | "break" = "off";
  let problems = 0;
  for (const punch of punches) {
    if (punch.type === "clock_in") {
      if (state !== "off") problems++;
      state = "work";
    } else if (punch.type === "clock_out") {
      if (state !== "work") problems++;
      state = "off";
    } else if (punch.type === "break_start") {
      if (state !== "work") problems++;
      state = "break";
    } else if (punch.type === "break_end") {
      if (state !== "break") problems++;
      state = "work";
    }
  }
  return problems;
}

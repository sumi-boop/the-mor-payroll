import { z } from "zod";

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const slot = z.object({
  weekday: z.number().int().min(0).max(6),
  startTime: time,
  endTime: time,
  headcount: z.number().int().min(0).max(99),
});
const positionName = z.string().trim().min(1).max(24);
export const positionRowsSchema = z.array(slot.extend({ name: positionName })).max(100);
const storedSchema = z.array(z.object({ name: positionName, slots: z.array(slot) }));
export type PositionRow = z.infer<typeof positionRowsSchema>[number];

export function readPositionStaffing(value: unknown) {
  const read = storedSchema.safeParse(value);
  return read.success ? read.data : [];
}

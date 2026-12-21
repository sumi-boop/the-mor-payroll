import { z } from "zod";

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const shiftPatternsSchema = z.array(z.object({
  name: z.string().trim().min(1).max(24),
  startTime: clock,
  endTime: clock,
  breakMinutes: z.number().int().min(0).max(1439).nullable(),
  breakStartTime: clock.nullable(),
})).max(24);

export type ShiftPattern = z.infer<typeof shiftPatternsSchema>[number];

export function readShiftPatterns(value: unknown): ShiftPattern[] {
  const result = shiftPatternsSchema.safeParse(value);
  return result.success ? result.data : [];
}

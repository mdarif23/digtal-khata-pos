import { z } from "zod";
import {
  getDenominationConfig,
  getShiftCloseBlockers,
} from "../cashRegisters/cashRegisters.service.js";

// These fields are appended to the previous command schemas. Absent fields
// must not change the JSON digest of an existing register journal entry.
const value = z.number().positive().max(99999999.99).multipleOf(0.01);
export const countFields = {
  denominations: z.array(z.object({
    value,
    count: z.number().int().min(0).max(99999999),
  }).strict()).min(1).max(30).optional(),
};
export const closingFields = {
  ...countFields,
  notes: z.string().trim().min(1).max(500).optional(),
  closeWindow: z.iso.datetime().optional(),
};

export async function registerCountStatus(businessId: number, shiftId?: number) {
  const configured = await getDenominationConfig(businessId);
  return {
    denominationCounts: true,
    denominationValues: configured.filter(n => value.safeParse(n).success),
    ...(shiftId && { blockers: await getShiftCloseBlockers(businessId, shiftId) }),
  };
}

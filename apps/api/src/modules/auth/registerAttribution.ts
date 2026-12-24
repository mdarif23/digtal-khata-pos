import { z } from "zod";
import { commissionSplitSchema } from "../sales/schemas/sales.schema.js";
import { getCommissionAttributionMode, listEligibleSalespeople } from "../commission/commission.attribution.js";
import { db } from "../../db/schema/index.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import type { registerAccess } from "./registerOperations.js";

type Actor = Awaited<ReturnType<typeof registerAccess>>;
export const installedCommission = z.object({
  shares: commissionSplitSchema.optional(),
  lines: z.array(z.number().int().positive().max(2147483647).nullable()).min(1).max(100).optional(),
}).strict().refine(c => !!c.shares || !!c.lines?.some(Boolean));

export async function commissionChoices({ b, l, can }: Actor) {
  if (!can("pos.create_sale") || !can("products.view")) return {};
  const mode = await getCommissionAttributionMode(db, b);
  if (mode !== "selected_optional" && mode !== "selected_required") return {};
  const people = (await listEligibleSalespeople(db, b, l)).map(({userId,fullName})=>({userId,fullName}));
  return { commission: { required: mode === "selected_required", people } };
}

// Reject invalid choices before opening an external payment. The sale
// transaction resolves eligible memberships again when recording the invoice.
export async function checkCommission(actor: Actor, count: number, choice?: z.infer<typeof installedCommission>) {
  const { commission } = await commissionChoices(actor);
  if (!commission) {
    if (choice) throw new ForbiddenError("Manual commission selection is no longer available.");
    return;
  }
  const { shares, lines } = choice ?? {};
  if (lines && lines.length !== count || (commission.required && !shares && (!lines || lines.includes(null))))
    throw new BadRequestError("Choose a salesperson for this sale or every item.");
  const eligible = new Set(commission.people.map(p=>p.userId));
  if (shares?.some(s=>!eligible.has(s.userId)) || lines?.some(id=>id !== null && !eligible.has(id)))
    throw new BadRequestError("Choose eligible salespeople assigned to this branch.");
}

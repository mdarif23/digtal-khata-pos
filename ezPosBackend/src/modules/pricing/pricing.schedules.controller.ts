import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { createPriceSchedule, decidePriceSchedule, listPriceSchedules, scheduleInput } from "./pricing.schedules.js";

async function access(req: Request) {
  const businessId = getBusinessId(req);
  const actorUserId = req.user!.id;
  return { businessId, actorUserId,
    locationIds: await listAccessibleLocationIds(businessId, actorUserId, callerHasPermission(req, "*")) };
}

export async function create(req: Request, res: Response) {
  try {
    const parsed = scheduleInput.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid pricing schedule.");
    const data = await createPriceSchedule(await access(req), parsed.data);
    publishRealtime(getBusinessId(req), null, { kind: "notification.created" });
    return res.status(201).json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to schedule the price change.");
  }
}

const paging = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export async function list(req: Request, res: Response) {
  try {
    const page = paging.safeParse(req.query);
    if (!page.success) throw new BadRequestError("Invalid page.");
    const data = await listPriceSchedules(await access(req), page.data.page, page.data.limit);
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to list scheduled prices.");
  }
}

const decisionInput = z.object({
  id: z.coerce.number().int().positive().max(2_147_483_647),
  action: z.enum(["approve", "reject", "cancel"]),
  reason: z.string().trim().min(1).max(300).optional(),
}).refine((value) => value.action === "approve" || value.reason, "Provide a decision reason.");
export async function decide(req: Request, res: Response) {
  try {
    const decision = decisionInput.safeParse({ id: req.params.id, action: req.params.action, reason: req.body?.reason });
    if (!decision.success) throw new BadRequestError(decision.error.issues[0]?.message ?? "Invalid decision.");
    const { id, action, reason } = decision.data;
    const scoped = await access(req);
    const data = await decidePriceSchedule(scoped, id, action, reason ?? null);
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to update the schedule.");
  }
}

import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { WILDCARD_PERMISSION } from "../../rbac/permissions.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { listPriceLists, priceListInputSchema, priceListOptions, savePriceList } from "./priceLists.service.js";

export async function getPriceLists(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const [lists, allowed] = await Promise.all([
      listPriceLists(businessId),
      listAccessibleLocationIds(businessId, req.user!.id, callerHasPermission(req, WILDCARD_PERMISSION)),
    ]);
    const ids = new Set(allowed);
    return res.json({
      success: true,
      data: lists.filter((list) => list.assignments.every(({ locationId }) => locationId == null || ids.has(locationId))),
    });
  } catch (error) {
    return sendSafeError(res, error, "Could not load price lists.");
  }
}

export async function getPriceListOptions(req: Request, res: Response) {
  try {
    const search = z.string().trim().max(80).optional().safeParse(req.query.search);
    if (!search.success) throw new BadRequestError("Invalid option search.");
    const businessId = getBusinessId(req);
    const [options, allowed] = await Promise.all([
      priceListOptions(businessId, search.data ?? ""),
      listAccessibleLocationIds(businessId, req.user!.id, callerHasPermission(req, WILDCARD_PERMISSION)),
    ]);
    return res.json({ success: true, data: { ...options, location: options.location.filter(({ id }) => allowed.includes(id)) } });
  } catch (error) {
    return sendSafeError(res, error, "Could not load price list options.");
  }
}

export async function putPriceList(req: Request, res: Response) {
  try {
    const parsed = priceListInputSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid price list.");
    const { data } = parsed;
    const businessId = getBusinessId(req);
    const listId = req.params.id == null ? undefined : Number(req.params.id);
    if (listId !== undefined && (!Number.isSafeInteger(listId) || listId <= 0 || data.revision == null)) {
      throw new BadRequestError("A valid price list and revision are required.");
    }
    const allowed = new Set(await listAccessibleLocationIds(
      businessId, req.user!.id, callerHasPermission(req, WILDCARD_PERMISSION),
    ));
    const saved = await savePriceList(businessId, req.user!.id, data, listId, allowed);
    return res.status(listId == null ? 201 : 200).json({ success: true, data: saved });
  } catch (error) {
    return sendSafeError(res, error, "Could not save the price list.");
  }
}

import { storeFilter } from "../commerce/storefrontScope.js";
import type { Request, Response } from "express";
import { z } from "zod";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { WILDCARD_PERMISSION } from "../../rbac/permissions.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as report from "./onlineProfitability.service.js";

const dateParam = z.iso.date();
const querySchema = z.object({
  storefrontId: storeFilter,
  from: dateParam.optional(),
  to: dateParam.optional(),
  locationId: z.coerce.number().int().positive().optional(),
  channel: z.enum(["woocommerce", "custom_storefront"]).optional(),
  courierName: z.string().trim().max(120).optional(),
  paymentMethod: z.string().trim().max(50).optional(),
  page: z.coerce.number().int().positive().optional(),
  pageSize: z.coerce.number().int().positive().max(100).optional(),
  sort: z.enum(["profit", "margin", "losses"]).optional(),
}).refine(({ from, to }) => !from || !to || from <= to);

function handler(load: (
  businessId: number, filters: report.ProfitabilityFilters,
  options: { page?: number | undefined; pageSize?: number | undefined; sort?: string | undefined },
) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      const parsed = querySchema.safeParse(req.query);
      if (!parsed.success) throw new BadRequestError("Invalid report filters.");
      const { page, pageSize, sort, ...filters } = parsed.data;
      const businessId = getBusinessId(req);
      const owner = req.membership!.permissions.includes(WILDCARD_PERMISSION);
      const allowed = !owner || filters.locationId
        ? await listAccessibleLocationIds(businessId, req.user!.id, owner) : undefined;
      if (filters.locationId && !allowed?.includes(filters.locationId)) throw new NotFoundError("Location not found.");
      const data = await load(businessId, { ...filters, accessibleLocationIds: owner ? undefined : allowed },
        { page, pageSize, sort });
      res.json({ success: true, data });
    } catch (err) {
      sendSafeError(res, err, "Unable to build the profitability report right now.");
    }
  };
}

export const getOnlineProfitabilitySummary = handler(report.getProfitabilitySummary);
export const getOnlineProfitabilityTrends = handler(report.getProfitabilityTrends);
export const getOnlineProfitabilityProducts = handler(report.getProfitabilityProducts);
export const getOnlineProfitabilityChannels = handler(report.getProfitabilityChannels);
export const getOnlineProfitabilityExpenses = handler(report.getProfitabilityExpenses);

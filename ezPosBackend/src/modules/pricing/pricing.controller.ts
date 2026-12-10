import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as pricingService from "./pricing.service.js";
import * as pricingRulesService from "./pricing.rules.service.js";
import {
  bulkApproveProposals,
  bulkUpdatePrices,
  decideProposal,
  generateProposals,
  listProposals,
  restoreHistoricalPrice,
  runAutoUpdateSweep,
} from "./pricing.apply.service.js";
import {
  applyPriceSchema,
  bulkApproveSchema,
  bulkUpdateSchema,
  priceHistoryQuerySchema,
  pricingPreviewSchema,
  pricingRuleCreateSchema,
  pricingRuleUpdateSchema,
  pricingSettingsUpdateSchema,
  proposalsQuerySchema,
} from "./pricing.validation.js";

/**
 * Pricing module controller (settings, preview, rules, materialization,
 * history). Cost fields in ANY pricing response are stripped for callers
 * without products.view_cost — same contract as the product catalog
 * (rbac/sanitize.ts).
 */

/** Strip cost-shaped fields from a pricing payload. */
function stripCostFields<T extends Record<string, unknown>>(row: T): T {
  const { cost: _cost, costAtChange: _costAtChange, oldCost: _oldCost, newCost: _newCost,
    currentMargin: _currentMargin, proposedMargin: _proposedMargin, estimatedProfitChange: _profit, ...rest } = row;
  return rest as T;
}

function includeCost(req: Request): boolean {
  return callerHasPermission(req, "products.view_cost");
}

function pricingLocations(req: Request) {
  return listAccessibleLocationIds(getBusinessId(req), req.user!.id, callerHasPermission(req, "*"));
}

export async function getPricingSettings(req: Request, res: Response) {
  try {
    const settings = await pricingService.getPricingSettingsView(
      getBusinessId(req),
    );
    return res.status(200).json({ success: true, data: settings });
  } catch (err) {
    return sendSafeError(res, err, "Unable to load pricing settings.");
  }
}

export async function putPricingSettings(req: Request, res: Response) {
  try {
    const parsed = pricingSettingsUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid pricing settings.",
        errors: parsed.error.flatten(),
      });
    }
    const settings = await pricingService.upsertPricingSettings(
      getBusinessId(req),
      parsed.data,
    );
    return res.status(200).json({ success: true, data: settings });
  } catch (err) {
    return sendSafeError(res, err, "Unable to save pricing settings.");
  }
}

export async function postPreview(req: Request, res: Response) {
  try {
    const parsed = pricingPreviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid pricing preview request.",
        errors: parsed.error.flatten(),
      });
    }
    const canViewCost = includeCost(req);
    const rows = await pricingService.previewVariantPricing(
      getBusinessId(req),
      canViewCost ? parsed.data : { ...parsed.data, profitability: undefined },
    );
    // Cost visibility: pricing.view callers without products.view_cost never
    // see cost figures (same rule as the product catalog).
    const data = canViewCost
      ? rows
      : rows.map((row) => ({ ...row, cost: null, profitability: null }));
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return sendSafeError(res, err, "Unable to calculate price previews.");
  }
}

// ---------------------------------------------------------------------------
// Rules (Phase 2)
// ---------------------------------------------------------------------------

export async function listRules(req: Request, res: Response) {
  try {
    const rows = await pricingRulesService.listRules(getBusinessId(req));
    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    return sendSafeError(res, err, "Unable to list pricing rules.");
  }
}

export async function createRule(req: Request, res: Response) {
  try {
    const parsed = pricingRuleCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid pricing rule.",
        errors: parsed.error.flatten(),
      });
    }
    const rule = await pricingRulesService.createRule(
      getBusinessId(req),
      req.user!.id,
      {
        categoryId: parsed.data.categoryId ?? null,
        productId: parsed.data.productId ?? null,
        variantId: parsed.data.variantId ?? null,
        method: parsed.data.method,
        percentage: parsed.data.percentage ?? null,
        fixedPrice: parsed.data.fixedPrice ?? null,
        isActive: parsed.data.isActive ?? true,
      },
    );
    return res.status(201).json({ success: true, data: rule });
  } catch (err) {
    return sendSafeError(res, err, "Unable to create the pricing rule.");
  }
}

export async function patchRule(req: Request, res: Response) {
  try {
    const ruleId = Number(req.params.id);
    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ID." });
    }
    const parsed = pricingRuleUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid pricing rule update.",
        errors: parsed.error.flatten(),
      });
    }
    const rule = await pricingRulesService.updateRule(
      getBusinessId(req),
      req.user!.id,
      ruleId,
      parsed.data,
    );
    return res.status(200).json({ success: true, data: rule });
  } catch (err) {
    return sendSafeError(res, err, "Unable to update the pricing rule.");
  }
}

export async function deleteRule(req: Request, res: Response) {
  try {
    const ruleId = Number(req.params.id);
    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ID." });
    }
    const rule = await pricingRulesService.deleteRule(getBusinessId(req), ruleId);
    return res.status(200).json({ success: true, data: rule });
  } catch (err) {
    return sendSafeError(res, err, "Unable to delete the pricing rule.");
  }
}

// ---------------------------------------------------------------------------
// Effective pricing + materialization (Phase 2)
// ---------------------------------------------------------------------------

export async function getVariantPricing(req: Request, res: Response) {
  try {
    const variantId = Number(req.params.variantId);
    if (!Number.isInteger(variantId) || variantId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ID." });
    }
    const view = await pricingRulesService.getVariantPricingView(
      getBusinessId(req),
      variantId,
    );
    const data = includeCost(req) ? view : stripCostFields(view);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return sendSafeError(res, err, "Unable to load the effective pricing.");
  }
}

export async function applyVariantPrice(req: Request, res: Response) {
  try {
    const variantId = Number(req.params.variantId);
    if (!Number.isInteger(variantId) || variantId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ID." });
    }
    const parsed = applyPriceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid apply-price request.",
        errors: parsed.error.flatten(),
      });
    }
    const result = await pricingRulesService.applyRecommendedPrice(
      getBusinessId(req),
      req.user!.id,
      variantId,
      parsed.data.reason ?? null,
    );
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Unable to apply the price change.");
  }
}

export async function listPriceHistory(req: Request, res: Response) {
  try {
    const parsed = priceHistoryQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid price history query.",
        errors: parsed.error.flatten(),
      });
    }
    const { rows, meta } = await pricingRulesService.listPriceHistory(
      getBusinessId(req),
      parsed.data,
      callerHasPermission(req, "*") ? undefined : await pricingLocations(req),
    );
    const data = includeCost(req) ? rows : rows.map(stripCostFields);
    return res.status(200).json({ success: true, rows: data, meta });
  } catch (err) {
    return sendSafeError(res, err, "Unable to load the price history.");
  }
}

export async function postRestorePrice(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const input = applyPriceSchema.safeParse(req.body ?? {});
    if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647 || !input.success || !input.data.reason) {
      return res.status(400).json({ success: false, message: "Provide a valid history entry and a reason." });
    }
    const data = await restoreHistoricalPrice(getBusinessId(req), req.user!.id, id, input.data.reason,
      callerHasPermission(req, "*") ? undefined : await pricingLocations(req));
    publishRealtime(getBusinessId(req), null, { kind: "product.changed", locationId: null });
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to restore this price.");
  }
}

// --- Phase 8: bulk, proposals, auto-update -----------------------------------

export async function postBulkUpdate(req: Request, res: Response) {
  try {
    const parsed = bulkUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid bulk update.",
        errors: parsed.error.flatten(),
      });
    }
    const result = await bulkUpdatePrices(
      getBusinessId(req),
      req.user!.id,
      getLocationId(req),
      parsed.data,
    );
    if (result.appliedCount) publishRealtime(getBusinessId(req), null, { kind: "product.changed", locationId: null });
    if (result.submittedCount) publishRealtime(getBusinessId(req), null, { kind: "notification.created" });
    return res.status(200).json({ success: true, data: includeCost(req) ? result
      : { ...result, rows: result.rows.map((row) => stripCostFields({ ...row })) } });
  } catch (err) {
    return sendSafeError(res, err, "Unable to run the bulk update.");
  }
}

export async function listProposalsHandler(req: Request, res: Response) {
  try {
    const parsed = proposalsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid proposal query.",
        errors: parsed.error.flatten(),
      });
    }
    const data = await listProposals(
      getBusinessId(req),
      parsed.data.status,
      parsed.data.page,
      parsed.data.pageSize,
      await pricingLocations(req),
    );
    return res.status(200).json({ success: true, data: includeCost(req) ? data
      : { ...data, rows: data.rows.map(stripCostFields) } });
  } catch (err) {
    return sendSafeError(res, err, "Unable to list proposals.");
  }
}

export async function postGenerateProposals(req: Request, res: Response) {
  try {
    const data = await generateProposals(getBusinessId(req), req.user!.id);
    if (data.created) publishRealtime(getBusinessId(req), null, { kind: "notification.created" });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return sendSafeError(res, err, "Unable to generate proposals.");
  }
}

export async function postProposalDecision(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid ID." });
    }
    const decision = req.params.decision === "approve" ? "approve" : "reject";
    if (req.params.decision !== "approve" && req.params.decision !== "reject") {
      return res
        .status(404)
        .json({ success: false, message: "Unknown proposal action." });
    }
    const parsed = applyPriceSchema.safeParse(req.body ?? {});
    if (!parsed.success || (decision === "reject" && !parsed.data.reason)) {
      return res.status(400).json({ success: false, message: "Provide a rejection reason of up to 300 characters." });
    }
    const reason = parsed.data.reason ?? null;
    const data = await decideProposal(
      getBusinessId(req),
      req.user!.id,
      id,
      decision,
      reason,
      await pricingLocations(req),
    );
    if (decision === "approve") publishRealtime(getBusinessId(req), null, { kind: "product.changed", locationId: null });
    return res.status(200).json({ success: true, data: includeCost(req) ? data : stripCostFields({ ...data }) });
  } catch (err) {
    return sendSafeError(res, err, "Unable to decide the proposal.");
  }
}

export async function postBulkApproveProposals(req: Request, res: Response) {
  try {
    const parsed = bulkApproveSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid bulk approval.",
        errors: parsed.error.flatten(),
      });
    }
    const data = await bulkApproveProposals(
      getBusinessId(req),
      req.user!.id,
      parsed.data.ids,
      await pricingLocations(req),
    );
    if (data.applied.length) publishRealtime(getBusinessId(req), null, { kind: "product.changed", locationId: null });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return sendSafeError(res, err, "Unable to approve the proposals.");
  }
}

export async function postAutoUpdateRun(req: Request, res: Response) {
  try {
    const data = await runAutoUpdateSweep(getBusinessId(req), req.user!.id);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return sendSafeError(res, err, "Unable to run the auto-update sweep.");
  }
}

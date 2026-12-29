import { env } from "../../config/env.js";
import express from "express";
import { z } from "zod";
import type { Request, Response } from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
  requireBusinessContext,
  requireFullAccess,
  getBusinessId,
} from "../../middleware/business.js";
import { requireLocationAccess, getLocationId } from "../../middleware/location.js";
import { requireTerminalContext, getTerminalId } from "../../middleware/terminalContext.js";
import { requirePermission } from "../../middleware/permissions.js";
import { requireSurfaceModes } from "../../middleware/storefront.js";
import { bridgePollRateLimit } from "../../middleware/rateLimit.js";
import { sendSafeError } from "../../utils/safeError.js";
import {
  applyOfflineOps,
  conflictResolutionSchema,
  getOfflineSession,
  grantAllocations,
  releaseExpiredBrowserAllocations,
  listConflicts,
  previewDeliveryFeeSettlement,
  resolveConflict,
  type OfflineOp,
} from "./offline.service.js";

/**
 * Offline terminal API (Phase 3). Every route requires a live USER session
 * AND a bound, active terminal (requireTerminalContext) — offline privileges
 * never outlive either. Revoked terminal/user ⇒ immediate 403.
 */
const router = express.Router();

// Offline terminals sync counter sales: physical surface only.
const surface = requireSurfaceModes(
  ["physical_only", "omnichannel"],
  "Offline terminals are not active for an online-only business. Switch the operating model in Settings → Business Operations.",
);

const read = [
  requireAuth,
  requireBusinessContext(),
  surface,
  requireLocationAccess(),
  requireTerminalContext(),
] as const;
const write = [...read, requireFullAccess] as const;
const manage = [...read, requirePermission("pos_terminal.manage")] as const;

const offlineOpSchema = z.object({
  version: z.literal(1).optional(),
  opId: z.string().trim().min(8).max(120),
  type: z.enum([
    "sale.create",
    "customer.create",
    "drawer.open",
    "drawer.movement",
    "drawer.close",
    "return.create",
  ]),
  recordedAt: z.string().optional(),
  payload: z.unknown(),
});

router.get("/api/offline/session", ...read, async (req: Request, res: Response) => {
  try {
    const terminalId = getTerminalId(req);
    if (terminalId === null) {
      return res.status(400).json({
        success: false,
        message: "Offline mode requires a bound terminal.",
      });
    }
    const data = await getOfflineSession(getBusinessId(req), getLocationId(req), terminalId);
    return res.status(200).json({ data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load the offline session.");
  }
});

const allocationsSchema = z.object({
  releaseExpiredOnly: z.boolean().optional(),
  browserCacheId: z.string().uuid().optional(),
  drainedThrough: z.number().int().positive().max(8640000000000000).optional(),
  requestedOnly: z.boolean().optional(),
  variantIds: z.array(z.number().int().positive()).max(2000),
});

router.post(
  "/api/offline/allocations",
  bridgePollRateLimit,
  ...write,
  async (req: Request, res: Response) => {
    try {
      const parsed = allocationsSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid allocation request.",
          errors: parsed.error.flatten(),
        });
      }
      const terminalId = getTerminalId(req);
      if (terminalId === null) {
        return res.status(400).json({
          success: false,
          message: "Offline mode requires a bound terminal.",
        });
      }
      if (parsed.data.releaseExpiredOnly) {
        const { browserCacheId, drainedThrough, variantIds, requestedOnly } = parsed.data;
        if (req.desktop || !requestedOnly || !browserCacheId || !drainedThrough || variantIds.length) {
          return res.status(400).json({ success: false, message: "A drained browser queue is required." });
        }
        const released = await releaseExpiredBrowserAllocations(
          getBusinessId(req), getLocationId(req), terminalId,
          { id: browserCacheId, drainedThrough, userId: req.user!.id },
        );
        return res.status(200).json({ data: { released } });
      }
      const data = await grantAllocations(
        getBusinessId(req),
        getLocationId(req),
        terminalId,
        parsed.data.variantIds,
        parsed.data.requestedOnly,
        parsed.data.requestedOnly && parsed.data.browserCacheId && !req.desktop
          ? { id: parsed.data.browserCacheId, drainedThrough: parsed.data.drainedThrough, userId: req.user!.id }
          : undefined,
      );
      return res.status(200).json({ data });
    } catch (err: unknown) {
      return sendSafeError(res, err, "Unable to grant offline allocations.");
    }
  },
);

const syncSchema = z.object({ ops: z.array(offlineOpSchema).max(200) });

router.post(
  "/api/offline/sync",
  bridgePollRateLimit,
  ...write,
  (req, res, next) => {
    if (env.syncEnabled && Array.isArray(req.body?.ops) && req.body.ops.some((op: { type: string }) =>
      !req.membership?.permissions.includes(op.type === "sale.create" ? "pos.create_sale" : "customers.create"))) {
      return res.status(403).json({ message: "You no longer have access to this operation. Preserve the queue." });
    }
    next();
  },
  async (req: Request, res: Response) => {
    try {
      const parsed = syncSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid offline ops.",
          errors: parsed.error.flatten(),
        });
      }
      const terminalId = getTerminalId(req);
      if (terminalId === null || !req.terminal) {
        return res.status(400).json({
          success: false,
          // Machine code: the POS offline panel surfaces a remediation hint
          // for exactly this failure (bind the device, then Retry).
          code: "TERMINAL_NOT_BOUND",
          message: "Offline sync requires a bound terminal.",
        });
      }
      const results = await applyOfflineOps(
        {
          businessId: getBusinessId(req),
          locationId: getLocationId(req),
          terminalId,
          terminalName: req.terminal.name,
          userId: req.user!.id,
          // Phase 1 (audit finding): the offline path previously hardcoded
          // callerIsOwner=true, letting any syncing user close another
          // cashier's drawer by replaying their client_session_id. The same
          // ownership rule as the online path now applies.
          callerIsOwner: req.membership?.permissions.includes("*") ?? false,
        },
        parsed.data.ops as OfflineOp[],
      );
      return res.status(200).json({ data: { results } });
    } catch (err: unknown) {
      return sendSafeError(res, err, "Unable to apply offline ops.");
    }
  },
);

router.get("/api/offline/conflicts", ...read, async (req: Request, res: Response) => {
  try {
    const data = await listConflicts(getBusinessId(req));
    return res.status(200).json({ data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load sync conflicts.");
  }
});

router.get("/api/offline/conflicts/:conflictId/settlement", ...manage, async (req: Request, res: Response) => {
  try {
    const conflictId = Number(req.params.conflictId);
    if (!Number.isInteger(conflictId) || conflictId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid conflict ID." });
    }
    const data = await previewDeliveryFeeSettlement(getBusinessId(req), conflictId, getLocationId(req), req.user!.id);
    return res.json({ data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to preview the fee settlement.");
  }
});

router.post(
  "/api/offline/conflicts/:conflictId/resolve",
  ...manage,
  (req, res, next) => ["approve_adjustment", "settle_adjustment"].includes(req.body?.action)
    ? requireFullAccess(req, res, next) : next(),
  async (req: Request, res: Response) => {
    try {
      const conflictId = Number(req.params.conflictId);
      if (!Number.isInteger(conflictId) || conflictId <= 0) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid conflict ID." });
      }
      const parsed = conflictResolutionSchema.safeParse(req.body?.action === undefined ? { action: "discard" } : req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, message: "Enter a valid conflict decision and fee amount." });
      }
      const data = await resolveConflict(
        getBusinessId(req),
        conflictId,
        parsed.data,
        req.user!.id,
        getLocationId(req),
        getTerminalId(req),
      );
      return res.status(200).json({ data });
    } catch (err: unknown) {
      return sendSafeError(res, err, "Unable to resolve the conflict.");
    }
  },
);

export default router;

import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getAssignedLocationScope, getLocationId } from "../../middleware/location.js";
import { getTerminalId } from "../../middleware/terminalContext.js";
import { getAllowMultipleDrawerSessions } from "../posSettings/posSettings.service.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { sendSafeError } from "../../utils/safeError.js";
import { WILDCARD_PERMISSION } from "../../rbac/permissions.js";
import { getRegisterSessionReport } from "./cashRegisters.service.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import {
  addCashMovement,
  closeSession,
  confirmCashDrop,
  createRegister,
  getDenominationConfig,
  getCurrentSession,
  getSessionDetail,
  listRegisters,
  listClosedRegisterSessions,
  openSession,
  reconcileSession,
  recordRegisterRecount,
  reopenSession,
  setDenominationConfig,
  updateRegister,
  verifyRegisterCount,
} from "./cashRegisters.service.js";
import { z } from "zod";
import { dateRangeSchema } from "../reports/reports.validation.js";
import { getDateBounds } from "../reports/reports.service.js";

function actor(req: Request): {
  userId: number;
  callerIsOwner: boolean;
  roleName: string | null;
} {
  if (!req.user || !req.membership) {
    throw new Error("actor() used on an unauthenticated route");
  }
  return {
    userId: req.user.id,
    callerIsOwner: req.membership.permissions.includes(WILDCARD_PERMISSION),
    roleName: req.membership.roleName ?? null,
  };
}

function auditCtx(req: Request): { actorRole: string | null } {
  return { actorRole: actor(req).roleName };
}

async function scopedAuditCtx(req: Request) {
  return { ...auditCtx(req), allowedLocationIds: await getAssignedLocationScope(req) };
}

const denominationRowSchema = z.object({
  value: z.number().finite().positive(),
  count: z.number().int().min(0),
});
const denominationSheetSchema = z.array(denominationRowSchema).max(30).optional();

const openSchema = z.object({
  openingCash: z.number().finite().min(0),
  openingDenominations: denominationSheetSchema,
});

const movementSchema = z.object({
  operationId:z.uuid().optional(),
  type: z.enum([
    "cash_in",
    "cash_out",
    "safe_deposit",
    "safe_withdrawal",
    "adjustment_in",
    "adjustment_out",
  ]),
  amount: z.number().finite().positive(),
  note: z.string().trim().max(500).optional(),
  recipientUserId: z.number().int().positive().optional(),
  referenceNo: z.string().trim().max(60).optional(),
  approvalToken: z.string().max(120).optional(),
});

const closeSchema = z.object({
  countedCash: z.number().finite().min(0),
  notes: z.string().trim().max(500).optional(),
  countedDenominations: denominationSheetSchema,
  countRequestId: z.uuid().optional(),
});

const reconcileSchema = z.object({
  countedCash: z.number().finite().min(0),
  notes: z.string().trim().max(500).optional(),
  countedDenominations: denominationSheetSchema,
});

const reopenSchema = z.object({
  approvalToken: z.string().min(1).max(120),
  reason: z.string().trim().max(500).optional(),
});

const denominationConfigSchema = z.object({
  denominations: z
    .array(z.number().finite().positive())
    .min(1)
    .max(15),
});

export async function getRegisters(req: Request, res: Response) {
  try {
    const data = await listRegisters(getBusinessId(req), getLocationId(req));
    res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    sendSafeError(res, err, "Unable to load registers.");
  }
}

export async function postRegister(req: Request, res: Response) {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (name === "" || name.length > 100) {
      return res
        .status(400)
        .json({ success: false, message: "A register name is required." });
    }
    const data = await createRegister(
      getBusinessId(req),
      getLocationId(req),
      name,
    );
    return res.status(201).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to create the register.");
  }
}

export async function patchRegister(req: Request, res: Response) {
  try {
    const registerId = Number(req.params.registerId);
    if (!Number.isInteger(registerId) || registerId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid register ID." });
    }
    const input: { name?: string; status?: "active" | "inactive" } = {};
    if (typeof req.body?.name === "string" && req.body.name.trim() !== "") {
      input.name = req.body.name.trim();
    }
    if (req.body?.status === "active" || req.body?.status === "inactive") {
      input.status = req.body.status;
    }
    const data = await updateRegister(getBusinessId(req), registerId, input);
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to update the register.");
  }
}

export async function postRegisterOpen(req: Request, res: Response) {
  try {
    const registerId = Number(req.params.registerId);
    if (!Number.isInteger(registerId) || registerId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid register ID." });
    }
    const parsed = openSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid opening cash.",
        errors: parsed.error.flatten(),
      });
    }
    const { userId } = actor(req);
    const businessId = getBusinessId(req);
    const allowMultiple = await getAllowMultipleDrawerSessions(businessId);
    const data = await openSession(
      businessId,
      userId,
      getLocationId(req),
      registerId,
      parsed.data.openingCash,
      getTerminalId(req),
      allowMultiple,
      {
        openingDenominations: parsed.data.openingDenominations ?? null,
        ...auditCtx(req),
      },
    );
    return res.status(201).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to open the register.");
  }
}

export async function getCurrentSessionHandler(req: Request, res: Response) {
  try {
    const { userId } = actor(req);
    const data = await getCurrentSession(getBusinessId(req), userId, { terminalId: req.desktop?.terminalId ?? getTerminalId(req) });
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load your register session.");
  }
}

export async function getSessionHandler(req: Request, res: Response) {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid session ID." });
    }
    const { userId, callerIsOwner } = actor(req);
    const hasSettingsView = callerHasPermission(req, "settings.view");
    // L3-003: settings.view holders may only read sessions at their
    // assigned locations (counted cash is money data).
    const data = await getSessionDetail(
      getBusinessId(req),
      userId,
      callerIsOwner,
      hasSettingsView,
      sessionId,
      callerIsOwner
        ? null
        : await listAccessibleLocationIds(getBusinessId(req), userId, false),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load the session.");
  }
}

export async function getReportCountHistory(req: Request, res: Response) {
  const sessionId = z.coerce.number().int().positive().safeParse(req.params.sessionId);
  if (!sessionId.success) return res.status(400).json({ message: "Invalid session ID." });
  try {
    const { userId, callerIsOwner } = actor(req);
    const data = await getSessionDetail(getBusinessId(req), userId, callerIsOwner, true, sessionId.data, await getAssignedLocationScope(req));
    return res.json({ data: { counts: data.status === "closed" ? data.counts : [] } });
  } catch (error) {
    return sendSafeError(res, error, "Unable to load register counts.");
  }
}

export async function getClosedRegisterReviews(req: Request, res: Response) {
  try {
    const rows = await listClosedRegisterSessions(getBusinessId(req), getLocationId(req));
    return res.json({ data: rows.map(({ id, registerName, userName, closedAt }) => ({ id, registerName, userName, closedAt })) });
  } catch (error) {
    return sendSafeError(res, error, "Unable to load closed registers.");
  }
}

export async function postCashMovement(req: Request, res: Response) {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid session ID." });
    }
    const parsed = movementSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid cash movement.",
        errors: parsed.error.flatten(),
      });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await addCashMovement(
      getBusinessId(req),
      userId,
      callerIsOwner,
      sessionId,
      parsed.data.type,
      parsed.data.amount,
      parsed.data.note,
      {
        ...(parsed.data.operationId && {operationId:parsed.data.operationId}),
        recipientUserId: parsed.data.recipientUserId ?? null,
        referenceNo: parsed.data.referenceNo ?? null,
        approvalToken: parsed.data.approvalToken ?? null,
        ...await scopedAuditCtx(req),
      },
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to record the cash movement.");
  }
}

export async function postCloseSession(req: Request, res: Response) {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid session ID." });
    }
    const parsed = closeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid closing data.",
        errors: parsed.error.flatten(),
      });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await closeSession(
      getBusinessId(req),
      userId,
      callerIsOwner,
      sessionId,
      parsed.data.countedCash,
      parsed.data.notes,
      {
        countedDenominations: parsed.data.countedDenominations ?? null,
        countRequestId: parsed.data.countRequestId,
        ...await scopedAuditCtx(req),
      },
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to close the register session.");
  }
}

const recountSchema = z.strictObject({
  countId: z.number().int().positive(),
  requestId: z.uuid(),
  countedCash: z.number().finite().min(0),
  notes: z.string().trim().min(3).max(500),
  countedDenominations: denominationSheetSchema,
  approvalToken: z.string().regex(/^[0-9a-f]{48}$/),
});

export async function postRecount(req: Request, res: Response) {
  const sessionId = z.coerce.number().int().positive().safeParse(req.params.sessionId);
  const input = recountSchema.safeParse(req.body);
  if (!sessionId.success || !input.success) return res.status(400).json({ message: "Invalid recount details." });
  try {
    const data = await recordRegisterRecount(getBusinessId(req), actor(req).userId, sessionId.data, input.data, await getAssignedLocationScope(req));
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to record the recount.");
  }
}

export async function postVerifyCount(req: Request, res: Response) {
  const ids = z.object({
    sessionId: z.coerce.number().int().positive(), countId: z.coerce.number().int().positive(),
  }).safeParse(req.params);
  const input = z.object({ approvalToken: z.string().regex(/^[0-9a-f]{48}$/) }).safeParse(req.body);
  if (!ids.success || !input.success) return res.status(400).json({ message: "Invalid count verification details." });
  try {
    const data = await verifyRegisterCount(getBusinessId(req), actor(req).userId, ids.data.sessionId,
      ids.data.countId, input.data.approvalToken, await getAssignedLocationScope(req));
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to verify the count.");
  }
}

/** Mid-shift blind count — records the interim variance, never a movement. */
export async function postReconcile(req: Request, res: Response) {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid session ID." });
    }
    const parsed = reconcileSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid reconciliation data.",
        errors: parsed.error.flatten(),
      });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await reconcileSession(
      getBusinessId(req),
      userId,
      callerIsOwner,
      sessionId,
      parsed.data.countedCash,
      parsed.data.countedDenominations ?? null,
      parsed.data.notes,
      await scopedAuditCtx(req),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to reconcile the drawer.");
  }
}

/** Controlled reopen — ALWAYS requires a manager approval token. */
export async function postReopen(req: Request, res: Response) {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid session ID." });
    }
    const parsed = reopenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "A manager approval is required to reopen a register session.",
        errors: parsed.error.flatten(),
      });
    }
    const { userId } = actor(req);
    const data = await reopenSession(
      getBusinessId(req),
      userId,
      sessionId,
      parsed.data.approvalToken,
      parsed.data.reason,
      await scopedAuditCtx(req),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to reopen the register session.");
  }
}

/** Manager confirmation that a cash drop reached the safe. */
export async function postConfirmDrop(req: Request, res: Response) {
  try {
    const sessionId = Number(req.params.sessionId);
    const transactionId = Number(req.params.transactionId);
    if (
      !Number.isInteger(sessionId) ||
      sessionId <= 0 ||
      !Number.isInteger(transactionId) ||
      transactionId <= 0
    ) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid session or transaction ID." });
    }
    const { userId } = actor(req);
    const data = await confirmCashDrop(
      getBusinessId(req),
      userId,
      sessionId,
      transactionId,
      await scopedAuditCtx(req),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to confirm the cash drop.");
  }
}

/** The business's denomination sheet (default set when unconfigured). */
export async function getDenominations(req: Request, res: Response) {
  try {
    const data = await getDenominationConfig(getBusinessId(req));
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load the denomination sheet.");
  }
}

/** Replaces the business's denomination sheet. */
export async function putDenominations(req: Request, res: Response) {
  try {
    const parsed = denominationConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid denomination configuration.",
        errors: parsed.error.flatten(),
      });
    }
    const { userId } = actor(req);
    const data = await setDenominationConfig(
      getBusinessId(req),
      userId,
      parsed.data.denominations,
      auditCtx(req),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to save the denomination sheet.");
  }
}

/** Register shift summaries for the reports hub (financial scope). */
export async function getRegisterSessionReportHandler(
  req: Request,
  res: Response,
) {
  try {
    const parsed = dateRangeSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid date range.",
        errors: parsed.error.flatten(),
      });
    }
    // I3-2: honor the shared period vocabulary (60d/90d/365d etc.) via the
    // same business-timezone bounds every other report uses — the handler
    // used to silently collapse any period-only query to TODAY.
    const bounds = await getDateBounds(getBusinessId(req), parsed.data);
    const data = await getRegisterSessionReport(
      getBusinessId(req),
      bounds.start,
      bounds.end,
      await getAssignedLocationScope(req),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load register summaries.");
  }
}

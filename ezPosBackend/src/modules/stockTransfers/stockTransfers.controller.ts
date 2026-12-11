import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import { WILDCARD_PERMISSION } from "../../rbac/permissions.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { ForbiddenError } from "../../utils/handleError.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import {
  cancelTransfer,
  createTransfer,
  createTransferReversal,
  getTransferDetail,
  getTransferExpenses,
  linkTransferExpense,
  listTransfers,
  listReplenishmentWarehouses,
  authorizeTransfer,
  receiveTransfer,
  recordTransferPick,
  shipTransfer,
  resolveStockTransferException,
  type TransferDetail,
} from "./stockTransfers.service.js";
import {
  createTransferSchema,
  receiveTransferSchema,
  pickTransferSchema,
  shipTransferSchema,
  approveTransferSchema,
  writeOffTransferExceptionSchema,
  recoverTransferExceptionSchema,
  reverseTransferSchema,
} from "./stockTransfers.validation.js";
import { listTransferLanes, saveTransferLane, transferLaneSchema } from "./transferLane.service.js";
import { readTransferPerformance } from "./transferPerformance.service.js";

const performanceRange = z.object({ from: z.iso.date(), to: z.iso.date() });

export async function getTransferPerformance(req: Request, res: Response) {
  try {
    const range = performanceRange.safeParse(req.query);
    if (!range.success) return res.status(400).json({ success: false, message: "Enter valid report dates." });
    const { userId, callerIsOwner } = actor(req);
    const { from, to } = range.data;
    const data = await readTransferPerformance({ businessId: getBusinessId(req), userId, owner: callerIsOwner,
      expenses: callerHasPermission(req, "expenses.view"), valuation: callerHasPermission(req, "products.view_cost") }, from, to);
    return res.json({ success: true, data });
  } catch (error) { return sendSafeError(res, error, "Unable to load transfer performance."); }
}

export async function getTransferLanes(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const { userId, callerIsOwner } = actor(req);
    const locationIds = callerIsOwner ? undefined : await listAccessibleLocationIds(businessId, userId, false);
    return res.json({ success: true, data: await listTransferLanes(businessId, locationIds) });
  } catch (error) { return sendSafeError(res, error, "Unable to load transfer routes."); }
}

export async function putTransferLane(req: Request, res: Response) {
  try {
    const result = transferLaneSchema.safeParse(req.body);
    if (!result.success) return res.status(400).json({ success: false, message: "Enter valid locations and route limits." });
    if (result.data.autoReserve && !callerHasPermission(req, "inventory.transfer_approve")) {
      throw new ForbiddenError("Transfer approval permission is required to enable automatic reservations.");
    }
    const businessId = getBusinessId(req);
    const { userId, callerIsOwner } = actor(req);
    if (!callerIsOwner) {
      const locations = await listAccessibleLocationIds(businessId, userId, false);
      if (!locations.includes(result.data.sourceId) || !locations.includes(result.data.destinationId)) {
        throw new ForbiddenError("Access to both locations is required to configure this route.");
      }
    }
    return res.json({ success: true, data: await saveTransferLane(businessId, userId, result.data) });
  } catch (error) { return sendSafeError(res, error, "Unable to save transfer route."); }
}

export async function getExpensesForTransfer(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    if (!Number.isSafeInteger(transferId) || transferId <= 0) return res.sendStatus(400);
    const { userId, callerIsOwner } = actor(req);
    return res.json({ success: true, data: await getTransferExpenses(getBusinessId(req), userId, callerIsOwner, transferId) });
  } catch (error) { return sendSafeError(res, error, "Unable to load transfer expenses."); }
}

export async function postTransferExpense(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    const expenseId = req.body?.expenseId;
    if (!Number.isSafeInteger(transferId) || transferId <= 0 || typeof expenseId !== "number" || !Number.isSafeInteger(expenseId) || expenseId <= 0) {
      return res.status(400).json({ success: false, message: "Select a valid transfer and expense." });
    }
    const { userId, callerIsOwner } = actor(req);
    return res.json({ success: true, data: await linkTransferExpense(getBusinessId(req), userId, callerIsOwner, transferId, expenseId) });
  } catch (error) { return sendSafeError(res, error, "Unable to link transfer expense."); }
}

export async function postTransferReversal(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    const result = reverseTransferSchema.safeParse(req.body);
    if (!Number.isSafeInteger(transferId) || transferId <= 0 || !result.success) {
      return res.status(400).json({ success: false, message: "Select the received quantities and provide a reversal reason." });
    }
    const { userId, callerIsOwner } = actor(req);
    return res.status(201).json({ success: true, data: viewForCaller(req,
      await createTransferReversal(getBusinessId(req), userId, callerIsOwner, transferId, result.data)) });
  } catch (error) {
    return sendSafeError(res, error, "Unable to create the linked reversal.");
  }
}

export async function postTransferPick(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    const result = pickTransferSchema.safeParse(req.body);
    if (!Number.isSafeInteger(transferId) || transferId <= 0 || !result.success) {
      return res.status(400).json({ success: false, message: "Enter a valid transfer and pick quantities." });
    }
    const { userId, callerIsOwner } = actor(req);
    return res.json({ success: true, data: viewForCaller(req,
      await recordTransferPick(getBusinessId(req), userId, callerIsOwner, transferId, result.data)) });
  } catch (error) {
    return sendSafeError(res, error, "Unable to record the transfer pick.");
  }
}

export async function getReplenishmentWarehouses(req: Request, res: Response) {
  try {
    const destinationId = Number(req.query.destinationId);
    if (!Number.isSafeInteger(destinationId) || destinationId <= 0) {
      return res.status(400).json({ success: false, message: "Choose a destination location." });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await listReplenishmentWarehouses(getBusinessId(req), userId, callerIsOwner, destinationId);
    return res.json({ success: true, data });
  } catch (error) {
    return sendSafeError(res, error, "Unable to load replenishment warehouses.");
  }
}

function viewForCaller(req: Request, detail: TransferDetail) {
  if (callerHasPermission(req, "products.view_cost")) return detail;
  return { ...detail, items: detail.items.map(({ unitCost: _cost, ...item }) => item) };
}

function actor(req: Request): {
  userId: number;
  callerIsOwner: boolean;
} {
  if (!req.user || !req.membership) {
    throw new Error("actor() used on an unauthenticated route");
  }
  return {
    userId: req.user.id,
    callerIsOwner: req.membership.permissions.includes(WILDCARD_PERMISSION),
  };
}

export async function getTransfers(req: Request, res: Response) {
  try {
    const { userId, callerIsOwner } = actor(req);
    const status =
      typeof req.query.status === "string" && req.query.status !== ""
        ? req.query.status
        : undefined;
    const data = await listTransfers(
      getBusinessId(req),
      userId,
      callerIsOwner,
      status,
    );
    res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    sendSafeError(res, err, "Unable to load transfers.");
  }
}

export async function getTransfer(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    if (!Number.isInteger(transferId) || transferId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid transfer ID." });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await getTransferDetail(
      getBusinessId(req),
      userId,
      callerIsOwner,
      transferId,
    );
    return res.status(200).json({ success: true, data: viewForCaller(req, data) });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load the transfer.");
  }
}

export async function postTransfer(req: Request, res: Response) {
  try {
    const result = createTransferSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer data.",
        errors: result.error.flatten(),
      });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await createTransfer(
      getBusinessId(req),
      userId,
      callerIsOwner,
      result.data,
    );
    return res.status(201).json({ success: true, data: viewForCaller(req, data) });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to create the transfer.");
  }
}

/** Phase 4 (Feature 17): explicit authorization step on a draft transfer. */
export async function postTransferAuthorize(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    if (!Number.isInteger(transferId) || transferId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid transfer ID." });
    }
    const result = approveTransferSchema.safeParse(req.body ?? {});
    if (!result.success) return res.status(400).json({ success: false, message: "Invalid approval quantities.", errors: result.error.flatten() });
    const { userId, callerIsOwner } = actor(req);
    const data = await authorizeTransfer(
      getBusinessId(req),
      userId,
      callerIsOwner,
      transferId,
      result.data,
    );
    return res.status(200).json({ success: true, data: viewForCaller(req, data) });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to authorize the transfer.");
  }
}

export async function postTransferShip(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    if (!Number.isInteger(transferId) || transferId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid transfer ID." });
    }
    const result = shipTransferSchema.safeParse(req.body ?? {});
    if (!result.success) return res.status(400).json({ success: false, message: "Invalid shipment data.", errors: result.error.flatten() });
    const { userId, callerIsOwner } = actor(req);
    const data = await shipTransfer(
      getBusinessId(req),
      userId,
      callerIsOwner,
      transferId,
      result.data,
    );
    return res.status(200).json({ success: true, data: viewForCaller(req, data) });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to ship the transfer.");
  }
}

export async function postTransferReceive(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    if (!Number.isInteger(transferId) || transferId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid transfer ID." });
    }
    const result = receiveTransferSchema.safeParse(req.body ?? {});
    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid receive data.",
        errors: result.error.flatten(),
      });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await receiveTransfer(
      getBusinessId(req),
      userId,
      callerIsOwner,
      transferId,
      result.data,
    );
    return res.status(200).json({ success: true, data: viewForCaller(req, data) });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to receive the transfer.");
  }
}

export async function postTransferCancel(req: Request, res: Response) {
  try {
    const transferId = Number(req.params.transferId);
    if (!Number.isInteger(transferId) || transferId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid transfer ID." });
    }
    const { userId, callerIsOwner } = actor(req);
    const data = await cancelTransfer(
      getBusinessId(req),
      userId,
      callerIsOwner,
      transferId,
    );
    return res.status(200).json({ success: true, data: viewForCaller(req, data) });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to cancel the transfer.");
  }
}

export async function postTransferExceptionWriteOff(req: Request, res: Response) {
  return postExceptionResolution(req, res, false);
}

export async function postTransferExceptionRecovery(req: Request, res: Response) {
  return postExceptionResolution(req, res, true);
}

async function postExceptionResolution(req: Request, res: Response, recover: boolean) {
  try {
    const transferId = Number(req.params.transferId);
    const exceptionId = Number(req.params.exceptionId);
    const result = (recover ? recoverTransferExceptionSchema : writeOffTransferExceptionSchema).safeParse(req.body);
    if (!result.success || ![transferId, exceptionId].every((id) => Number.isSafeInteger(id) && id > 0)) {
      return res.status(400).json({ success: false, message: "Transfer, exception, and resolution details are required." });
    }
    const { userId, callerIsOwner } = actor(req);
    const resolution = "target" in result.data ? result.data.target === "source" ? "returned" : "received" : "written_off";
    const detail = await resolveStockTransferException(getBusinessId(req), userId, callerIsOwner, transferId, exceptionId,
      result.data.reason, resolution);
    return res.json({ success: true, data: viewForCaller(req, detail) });
  } catch (error) {
    return sendSafeError(res, error, "Unable to resolve the transfer exception.");
  }
}

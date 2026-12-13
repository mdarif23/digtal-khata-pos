import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { sales } from "../../db/schema/sales.js";
import { NotFoundError } from "../../utils/handleError.js";
import { workQueue, storeFilter } from "./storefrontScope.js";
import type { Request, Response } from "express";
import { z } from "zod";
import {
  assignOnlineOrder,
  cancelOnlineOrder,
  confirmOnlineOrder,
  getOrderDetail,
  getOrdersSummary,
  listAssignableStaff,
  listUnifiedOrders,
  markOnlineOrderPaid,
  updateFulfillmentStatus,
} from "../commerce/orders.service.js";
import {
  addOrderPackage,
  deleteOrderPackage,
  deliverOrder,
  getOrderFulfillment,
  getOrderPackagingDefaults,
  markOrderDeliveryFailed,
  markOrderReadyToShip,
  shipOrder,
  startOrderProcessing,
  updateOrderPackage,
  updateOrderShipment,
} from "../commerce/fulfillment.service.js";
import { getOrderTimeline } from "../commerce/orderTimeline.service.js";
import { getBusinessId } from "../../middleware/business.js";
import { resolveRequestLocation } from "../../middleware/location.js";
import { confirmPickup, markPickupReady } from "./pickup.service.js";
import { bookSteadfastOrder, processSteadfastWebhook, refreshSteadfastOrder, rotateSteadfastWebhookToken, saveSteadfastCredentials } from "./steadfast.service.js";
import { steadfastCredentialsSchema } from "./steadfast.client.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { saleRefundRequestSchema } from "../sales/schemas/sales.schema.js";
import { createMultipleRefunds } from "../sales/sales.service.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { changeFulfillmentLocation, getFulfillmentLocationOptions } from "./fulfillmentLocation.service.js";

async function orderLocationScope(req: Request) {
  const businessId = getBusinessId(req);
  const userId = req.user!.id;
  return { businessId, userId, accessibleLocationIds: await listAccessibleLocationIds(businessId, userId, callerHasPermission(req, "*")) };
}

async function requireOrderBranch(req: Request, orderId: number) {
  if (callerHasPermission(req, "*")) return;
  const { businessId, accessibleLocationIds } = await orderLocationScope(req);
  const [order] = await db.select({ locationId: sales.locationId }).from(sales)
    .where(and(eq(sales.businessId, businessId), eq(sales.id, orderId)));
  if (!order?.locationId || !accessibleLocationIds.includes(order.locationId)) {
    throw new NotFoundError("Order not found.");
  }
}

export async function getOrderFulfillmentLocations(req: Request, res: Response) {
  try {
    const orderId = z.coerce.number().int().positive().parse(req.params.orderId);
    return res.json({ success: true, data: await getFulfillmentLocationOptions(await orderLocationScope(req), orderId) });
  } catch (error) { return sendSafeError(res, error, "Unable to check alternative fulfillment locations."); }
}

export async function updateOrderFulfillmentLocation(req: Request, res: Response) {
  try {
    const orderId = z.coerce.number().int().positive().safeParse(req.params.orderId);
    const input = z.object({ locationId: z.number().int().positive(), expectedSourceId: z.number().int().positive() }).safeParse(req.body);
    if (!orderId.success || !input.success) throw new BadRequestError("Select a valid fulfillment location.");
    return res.json({ success: true, data: await changeFulfillmentLocation(await orderLocationScope(req), orderId.data,
      input.data.locationId, input.data.expectedSourceId) });
  } catch (error) { return sendSafeError(res, error, "Unable to move the order’s reservations."); }
}

const steadfastReturnRequestSchema = saleRefundRequestSchema.extend({ requestKey: z.uuid() });

export async function recordSteadfastReturn(req: Request, res: Response) {
  try {
    const orderId = z.coerce.number().int().positive().safeParse(req.params.orderId);
    const parsed = steadfastReturnRequestSchema.safeParse(req.body);
    if (!orderId.success || !parsed.success) throw new BadRequestError("Invalid Steadfast return details.");
    const { locationId } = await resolveRequestLocation(req);
    const { requestKey, ...options } = parsed.data;
    const result = await createMultipleRefunds(getBusinessId(req), orderId.data, options, req.user!.id,
      { requestKey, locationId, actorUserId: req.user!.id });
    res.status(result.replayed ? 200 : 201).json({ success: true, data: result });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to record the Steadfast return.");
  }
}

function serialScans(req:Request){
 const parsed=z.record(z.string().regex(/^\d+$/),z.array(z.string().trim().min(1).max(100)).max(500)).optional().safeParse(req.body?.serials);
 if(!parsed.success)throw new BadRequestError("Invalid serial scan list.");
 if(parsed.data&&Object.keys(parsed.data).length&&!callerHasPermission(req,"orders.pack"))throw new BadRequestError("Packing permission required to assign serials.");
 return parsed.data;
}
const listSchema = z.object({
  storefrontId: storeFilter,
  queue:workQueue.optional(),
  channel: z.enum(["woocommerce", "custom_storefront", "counter_delivery"]).optional(),
  status: z.string().optional(),
  fulfillmentStatus: z.string().optional(),
  search: z.string().optional(),
  locationId: z.coerce.number().int().positive().optional(),
  // Assignment filter: "me" resolves to the caller server-side — the client
  // never picks an arbitrary user id for scoping.
  assignee: z
    .union([z.literal("me"), z.literal("unassigned"), z.coerce.number().int().positive()])
    .optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "from must be YYYY-MM-DD")
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "to must be YYYY-MM-DD")
    .optional(),
  page: z.coerce.number().int().positive().optional(),
  pageSize: z.coerce.number().int().positive().max(100).optional(),
});

const summarySchema = listSchema.omit({
  queue:true,
  status: true,
  fulfillmentStatus: true,
  search: true,
  page: true,
  pageSize: true,
  assignee: true,
});

export async function getOrderSummary(req: Request, res: Response) {
  const parsed = summarySchema.safeParse(req.query);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid summary filters." });
  }
  try {
    res.status(200).json({
      success: true,
      data: await getOrdersSummary(getBusinessId(req), {...parsed.data,accessible:parsed.data.storefrontId && !callerHasPermission(req,'*')?(await orderLocationScope(req)).accessibleLocationIds:undefined}),
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the orders summary right now.");
  }
}

// The owner portal includes walk-in sales across locations. Keep fulfillment
// screens and location-restricted staff on their existing scope.
function includeCounter(req: Request) {
  return req.query.scope === "all-sales" && req.membership?.permissions?.includes("*") === true;
}

export async function getOrders(req: Request, res: Response) {
  const parsed = listSchema.extend({
    channel: z.enum(["woocommerce", "custom_storefront", "counter_delivery", "pos"]).optional(),
  }).safeParse(req.query);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid order filters." });
  }
  try {
    // "me" never travels as a client-chosen id — resolve the caller here.
    const { assignee, ...rest } = parsed.data;
    if (rest.channel === "pos" && !includeCounter(req))
      return res.status(403).json({ success: false, message: "Business-wide sales require owner access." });
    const assigneeFilter =
      assignee === "me" ? (req.user?.id as number) : assignee;
    res.status(200).json({
      success: true,
      ...((await listUnifiedOrders(getBusinessId(req), {
        ...rest,
        includeCounter: includeCounter(req),
        accessible: rest.storefrontId && !callerHasPermission(req,"*") ? (await orderLocationScope(req)).accessibleLocationIds : undefined,
        assignee: assigneeFilter,
      })) as object),
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load orders right now.");
  }
}

export async function getOrder(req: Request, res: Response) {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    await requireOrderBranch(req,orderId);
    res.status(200).json({
      success: true,
      data: await getOrderDetail(getBusinessId(req), orderId, includeCounter(req)),
    });
  } catch (err) {
    sendSafeError(res, err, "Order not found.");
  }
}

function parseOrderId(req: Request): number | null {
  const orderId = Number(req.params.orderId);
  return Number.isInteger(orderId) && orderId > 0 ? orderId : null;
}

const fulfillmentSchema = z.object({
  status: z.enum([
    "confirmed",
    "processing",
    "packed",
    "ready_to_ship",
    "shipped",
    "delivered",
  ]),
});

/** Legacy transition endpoint (Phase 9.5) — kept for compatibility; the
 * granular workflow endpoints below are preferred. */
export async function setFulfillmentStatus(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  const parsed = fulfillmentSchema.safeParse(req.body);
  if (orderId === null || !parsed.success) {
    return res.status(400).json({
      success: false,
      message: "A valid order ID and fulfillment status are required.",
    });
  }
  try {
    await requireOrderBranch(req, orderId);
    await updateFulfillmentStatus(
      getBusinessId(req),
      orderId,
      parsed.data.status,
      { actorUserId: req.user?.id ?? null },
    );
    res.status(200).json({
      success: true,
      message: `Fulfillment updated to ${parsed.data.status}.`,
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to update fulfillment right now.");
  }
}

const markPaidSchema = z.object({
  method: z.enum(["cash", "bangla_qr", "card", "sslcommerz"]).optional(),
  reference: z.string().max(100).nullish(),
  amount: z.coerce.number().positive().optional(),
  gatewayFee: z.coerce.number().nonnegative().optional(),
});

export async function markPaid(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = markPaidSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid payment details." });
  }
  try {
    await requireOrderBranch(req, orderId);
    await markOnlineOrderPaid(getBusinessId(req), orderId, {
      method: parsed.data.method,
      reference: parsed.data.reference ?? null,
      amount: parsed.data.amount,
      gatewayFee: parsed.data.gatewayFee,
      actorUserId: req.user?.id ?? null,
    });
    res.status(200).json({
      success: true,
      message: "Payment recorded. The order is confirmed and stock deducted.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to record the payment right now.");
  }
}

// ---------------------------------------------------------------------------
// Workflow endpoints (module two §6)
// ---------------------------------------------------------------------------

export async function confirmOrder(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    // Portal confirmation of a pending order. COD orders confirmed here
    // stay unpaid — record the collection explicitly (mark-paid/deliver).
    // For prepaid gateways the verify core is the normal path; a direct
    // confirm is an explicit staff action and marks the sale paid.
    await requireOrderBranch(req, orderId);
    await confirmOnlineOrder(getBusinessId(req), orderId,{actorUserId:req.user!.id,serials:serialScans(req)});
    res.status(200).json({
      success: true,
      message: "Order confirmed. Stock deducted and reservations locked in.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to confirm the order right now.");
  }
}

export async function startProcessing(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    await requireOrderBranch(req, orderId);
    await startOrderProcessing(getBusinessId(req), orderId, {
      actorUserId: req.user?.id ?? null,
    });
    res.status(200).json({ success: true, message: "Processing started." });
  } catch (err) {
    sendSafeError(res, err, "Unable to start processing right now.");
  }
}

const cancelSchema = z.object({
  // WP-001: the FE sends `{ reason: null }` when no reason was typed —
  // `.optional()` alone rejects null (zod 4 strips nothing, null fails the
  // check) and the whole action 400s.
  reason: z.string().max(500).nullish(),
});

export async function cancelOrder(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = cancelSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid cancellation details." });
  }
  try {
    await requireOrderBranch(req, orderId);
    await cancelOnlineOrder(
      getBusinessId(req),
      orderId,
      parsed.data.reason ?? null,
      req.user?.id ?? null,
    );
    res.status(200).json({
      success: true,
      message: "Order cancelled and stock reservations released.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to cancel the order right now.");
  }
}

export async function readyForPickup(req: Request, res: Response) {
  try {
    const orderId = parseOrderId(req);
    if (orderId === null) throw new BadRequestError("A valid order ID is required.");
    const { locationId } = await resolveRequestLocation(req);
    await markPickupReady(getBusinessId(req), orderId, locationId, req.user!.id);
    res.json({ success: true, message: "Order marked ready for pickup." });
  } catch (err) {
    sendSafeError(res, err, "Unable to mark the order ready for pickup.");
  }
}

export async function collectPickup(req: Request, res: Response) {
  try {
    const orderId = parseOrderId(req);
    if (orderId === null) throw new BadRequestError("A valid order ID is required.");
    const parsed = z.object({ code: z.string().trim().regex(/^[a-f\d]{12}$/i), cashReceived: z.literal(true) }).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Enter the pickup code and confirm cash collection.");
    const { locationId } = await resolveRequestLocation(req);
    await confirmPickup(getBusinessId(req), orderId, locationId, req.user!.id, parsed.data.code.toUpperCase(),serialScans(req));
    res.json({ success: true, message: "Pickup confirmed." });
  } catch (err) {
    sendSafeError(res, err, "Unable to confirm the pickup.");
  }
}

export async function getTimeline(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    res.status(200).json({
      success: true,
      data: await getOrderTimeline(getBusinessId(req), orderId),
    });
  } catch (err) {
    sendSafeError(res, err, "Order not found.");
  }
}

export async function getFulfillment(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    res.status(200).json({
      success: true,
      data: await getOrderFulfillment(getBusinessId(req), orderId),
    });
  } catch (err) {
    sendSafeError(res, err, "Order not found.");
  }
}

export async function getPackagingDefaults(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    res.status(200).json({
      success: true,
      data: await getOrderPackagingDefaults(getBusinessId(req), orderId),
    });
  } catch (err) {
    sendSafeError(res, err, "Order not found.");
  }
}

const optionalPositive = z.coerce.number().nonnegative().nullable().optional();
const optionalText = z.string().max(1000).nullable().optional();

const packageSchema = z.object({
  packageType: z.string().max(50).nullable().optional(),
  weightKg: optionalPositive,
  lengthCm: optionalPositive,
  widthCm: optionalPositive,
  heightCm: optionalPositive,
  materialsNote: optionalText,
  packingCost: optionalPositive,
  notes: optionalText,
});

export async function createPackage(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = packageSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid package details." });
  }
  try {
    await requireOrderBranch(req, orderId);
    const pkg = await addOrderPackage(
      getBusinessId(req),
      orderId,
      req.user?.id ?? null,
      parsed.data,
    );
    res.status(201).json({ success: true, data: pkg });
  } catch (err) {
    sendSafeError(res, err, "Unable to record the package right now.");
  }
}

export async function patchPackage(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  const packageId = Number(req.params.packageId);
  if (
    orderId === null ||
    !Number.isInteger(packageId) ||
    packageId <= 0
  ) {
    return res.status(400).json({
      success: false,
      message: "A valid order ID and package ID are required.",
    });
  }
  const parsed = packageSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid package details." });
  }
  try {
    await requireOrderBranch(req, orderId);
    await updateOrderPackage(
      getBusinessId(req),
      orderId,
      packageId,
      req.user?.id ?? null,
      parsed.data,
    );
    res.status(200).json({ success: true, message: "Package updated." });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the package right now.");
  }
}

export async function removePackage(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  const packageId = Number(req.params.packageId);
  if (orderId === null || !Number.isInteger(packageId) || packageId <= 0) {
    return res.status(400).json({
      success: false,
      message: "A valid order ID and package ID are required.",
    });
  }
  try {
    await deleteOrderPackage(
      getBusinessId(req),
      orderId,
      packageId,
      req.user?.id ?? null,
    );
    res.status(200).json({ success: true, message: "Package removed." });
  } catch (err) {
    sendSafeError(res, err, "Unable to remove the package right now.");
  }
}

export async function readyToShip(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    await requireOrderBranch(req, orderId);
    await markOrderReadyToShip(getBusinessId(req), orderId, {
      actorUserId: req.user?.id ?? null,
    });
    res
      .status(200)
      .json({ success: true, message: "Order is ready to ship." });
  } catch (err) {
    sendSafeError(res, err, "Unable to mark the order ready to ship.");
  }
}

const isoDate = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date")
  .nullable()
  .optional();

const shipSchema = z.object({
  courierName: z.string().min(1).max(120),
  courierService: z.string().max(120).nullable().optional(),
  trackingNumber: z.string().min(1).max(120),
  expectedDeliveryDate: isoDate,
  shippingCost: optionalPositive,
  notes: optionalText,
  referenceUrl: z.string().max(300).nullable().optional(),
});

export async function ship(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = z.union([z.strictObject({ bookedCourier: z.literal(true) }), shipSchema]).safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: "Courier company and tracking number are required.",
    });
  }
  try {
    await requireOrderBranch(req, orderId);
    const shipment = await shipOrder(
      getBusinessId(req),
      orderId,
      req.user?.id ?? null,
      "bookedCourier" in parsed.data ? undefined : parsed.data,
    );
    res.status(200).json({ success: true, data: shipment });
  } catch (err) {
    sendSafeError(res, err, "Unable to record the shipment right now.");
  }
}

export async function configureSteadfast(req: Request, res: Response) {
  try {
    const input = steadfastCredentialsSchema.safeParse(req.body);
    if (!input.success) throw new BadRequestError("Enter both Steadfast merchant API keys.");
    await saveSteadfastCredentials(getBusinessId(req), req.user!.id, input.data);
    res.json({ success: true, data: { configured: true } });
  } catch (err) {
    sendSafeError(res, err, "Unable to save the Steadfast connection.");
  }
}

export async function rotateSteadfastWebhook(req: Request, res: Response) {
  try {
    const data = await rotateSteadfastWebhookToken(getBusinessId(req), req.user!.id);
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to issue the Steadfast webhook token.");
  }
}

export async function receiveSteadfastWebhook(req: Request, res: Response) {
  const id = req.params.businessId;
  const businessId = typeof id === "string" && /^[1-9]\d{0,9}$/.test(id) ? Number(id) : 0;
  if (!businessId || businessId > 2_147_483_647) return res.status(401).json({ status: "error" });
  try {
    await processSteadfastWebhook(businessId, req.get("Authorization"), req.body);
    res.json({ status: "success" });
  } catch (err) {
    sendSafeError(res, err, "Unable to process the Steadfast update.");
  }
}

export async function bookSteadfast(req: Request, res: Response) {
  try {
    const orderId = parseOrderId(req);
    if (orderId === null) throw new BadRequestError("A valid order ID is required.");
    await requireOrderBranch(req, orderId);
    const shipment = await bookSteadfastOrder(getBusinessId(req), orderId, req.user!.id);
    res.json({ success: true, data: shipment });
  } catch (err) {
    sendSafeError(res, err, "Unable to book the Steadfast shipment.");
  }
}

export async function refreshSteadfast(req: Request, res: Response) {
  try {
    const orderId = parseOrderId(req);
    if (orderId === null) throw new BadRequestError("A valid order ID is required.");
    await requireOrderBranch(req, orderId);
    const shipment = await refreshSteadfastOrder(getBusinessId(req), orderId, req.user!.id);
    res.json({ success: true, data: shipment });
  } catch (err) {
    sendSafeError(res, err, "Unable to check Steadfast tracking.");
  }
}

const shipmentPatchSchema = z.object({
  courierName: z.string().max(120).nullable().optional(),
  courierService: z.string().max(120).nullable().optional(),
  trackingNumber: z.string().max(120).nullable().optional(),
  expectedDeliveryDate: isoDate,
  shippingCost: optionalPositive,
  notes: optionalText,
  referenceUrl: z.string().max(300).nullable().optional(),
});

export async function patchShipment(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = shipmentPatchSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid shipment details." });
  }
  try {
    await requireOrderBranch(req, orderId);
    const shipment = await updateOrderShipment(
      getBusinessId(req),
      orderId,
      parsed.data,
    );
    res.status(200).json({ success: true, data: shipment });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the shipment right now.");
  }
}

const deliverSchema = z.object({
  idempotencyKey: z.string().uuid().optional(),
  codCollected: z.boolean().optional(),
  codAmount: z.coerce.number().positive().optional(),
  codMethod: z.enum(["cash", "bangla_qr", "card", "sslcommerz"]).optional(),
  codReference: z.string().max(100).nullable().optional(),
  codGatewayFee: z.coerce.number().nonnegative().optional(),
});

export async function deliver(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = deliverSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid delivery details." });
  }
  try {
    if(parsed.data.codCollected && !callerHasPermission(req,"orders.mark_paid"))
      return res.status(403).json({success:false,message:"Payment collection permission required."});
    await requireOrderBranch(req, orderId);
    await deliverOrder(getBusinessId(req), orderId, req.user?.id ?? null, {
      codCollected: parsed.data.codCollected,
      idempotencyKey: parsed.data.idempotencyKey,
      codAmount: parsed.data.codAmount,
      codMethod: parsed.data.codMethod,
      codReference: parsed.data.codReference ?? null,
      codGatewayFee: parsed.data.codGatewayFee,
    });
    res.status(200).json({
      success: true,
      message: "Order delivered.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to record the delivery right now.");
  }
}

// ---------------------------------------------------------------------------
// Assignment (Flexible Operating Model Phase 3, migration 0088)
// ---------------------------------------------------------------------------

const assignSchema = z.object({
  userId: z.coerce.number().int().positive(),
});

/** POST /:orderId/assign — body { userId }. Reassignment = assign again. */
export async function assignOrder(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = assignSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "A valid assignee user ID is required." });
  }
  try {
    const { accessibleLocationIds } = await orderLocationScope(req);
    await assignOnlineOrder(
      getBusinessId(req),
      orderId,
      parsed.data.userId,
      req.user?.id ?? null,
      accessibleLocationIds,
    );
    res.status(200).json({
      success: true,
      message: "Order assigned.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to assign the order right now.");
  }
}

/** DELETE /:orderId/assign — clears the assignment (history kept). */
export async function unassignOrder(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  try {
    const { accessibleLocationIds } = await orderLocationScope(req);
    await assignOnlineOrder(getBusinessId(req), orderId, null, req.user?.id ?? null, accessibleLocationIds);
    res.status(200).json({
      success: true,
      message: "Order unassigned.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to unassign the order right now.");
  }
}

/**
 * GET /orders/assignable-staff — active members for the assignee picker.
 * Deliberately NOT behind users.view: the picker needs names, not the staff
 * admin; orders.assign is the authority here.
 */
export async function getAssignableStaff(req: Request, res: Response) {
  try {
    const { businessId, accessibleLocationIds } = await orderLocationScope(req);
    let branches = accessibleLocationIds;
    if (req.query.orderId !== undefined) {
      const parsed = z.coerce.number().int().positive().safeParse(req.query.orderId);
      if (!parsed.success) throw new BadRequestError("Invalid order.");
      const [order] = await db.select({ locationId: sales.locationId }).from(sales)
        .where(and(eq(sales.businessId, businessId), eq(sales.id, parsed.data)));
      if (!order?.locationId || !branches.includes(order.locationId)) throw new NotFoundError("Order not found.");
      branches = [order.locationId];
    }
    res.status(200).json({
      success: true,
      data: await listAssignableStaff(businessId, branches),
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the team right now.");
  }
}

// ---------------------------------------------------------------------------
// Failed delivery (Flexible Operating Model Phase 3)
// ---------------------------------------------------------------------------

const deliveryFailedSchema = z.object({
  // WP-001: the POS "Mark delivery failed" button posts `{ note: null }`
  // when no note was typed — accept null (the service already normalizes it
  // to a NULL column) or this action 400s on every click.
  note: z.string().max(500).nullish(),
});

/** POST /:orderId/delivery-failed — marks the active shipment failed. */
export async function deliveryFailed(req: Request, res: Response) {
  const orderId = parseOrderId(req);
  if (orderId === null) {
    return res
      .status(400)
      .json({ success: false, message: "A valid order ID is required." });
  }
  const parsed = deliveryFailedSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid delivery-failure details." });
  }
  try {
    await requireOrderBranch(req, orderId);
    await markOrderDeliveryFailed(
      getBusinessId(req),
      orderId,
      req.user?.id ?? null,
      parsed.data.note ?? null,
    );
    res.status(200).json({
      success: true,
      message:
        "Delivery marked failed. Update the shipment and record the delivery again (or process a return).",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to mark the delivery failed right now.");
  }
}

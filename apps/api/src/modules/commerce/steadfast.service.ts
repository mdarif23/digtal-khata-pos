import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { salePackages } from "../../db/schema/salePackages.js";
import { sales } from "../../db/schema/sales.js";
import { steadfastCourierConfigs } from "../../db/schema/steadfastCourierConfigs.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { decryptSecret, encryptSecret } from "../../utils/encryption.js";
import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from "../../utils/handleError.js";
import { getEditableSaleInTx } from "./fulfillment.service.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { applyFulfillmentTransitionInTx } from "./orders.service.js";
import { bookSteadfast, checkSteadfast, checkSteadfastReturn, STEADFAST_TRACKING_PAGE, steadfastCredentialsSchema, steadfastReturnStatus, steadfastWebhookSchema, type SteadfastCredentials } from "./steadfast.client.js";

const TRACKING_REFRESH_MS = 60_000;
const BOOKING_SETTLE_MS = 30_000;
const webhookPath = "/api/couriers/steadfast/webhook";
export const steadfastWebhookRoute = `${webhookPath}/:businessId`;

export async function saveSteadfastCredentials(businessId: number, actorUserId: number, credentials: SteadfastCredentials) {
  const credentialsEncrypted = encryptSecret(JSON.stringify(credentials));
  await db.transaction(async (tx) => {
    await tx.insert(steadfastCourierConfigs).values({ businessId, credentialsEncrypted })
      .onConflictDoUpdate({ target: steadfastCourierConfigs.businessId, set: { credentialsEncrypted, updatedAt: new Date() } });
    await recordAuditInTx(tx, { businessId, actorUserId, action: "courier.steadfast.configured", entityType: "courier_config", entityId: businessId });
  });
}

export async function rotateSteadfastWebhookToken(businessId: number, actorUserId: number) {
  const token = randomBytes(32).toString("hex");
  await db.transaction(async (tx) => {
    const [settings] = await tx.update(steadfastCourierConfigs)
      .set({ webhookTokenHash: createHash("sha256").update(token).digest("hex"), updatedAt: new Date() })
      .where(eq(steadfastCourierConfigs.businessId, businessId)).returning({ businessId: steadfastCourierConfigs.businessId });
    if (!settings) throw new ConflictError("Connect Steadfast before setting up its webhook.");
    await recordAuditInTx(tx, { businessId, actorUserId, action: "courier.steadfast.webhook_token_rotated", entityType: "courier_config", entityId: businessId });
  });
  return { token, callbackPath: `${webhookPath}/${businessId}` };
}

async function getCredentials(tx: Tx, businessId: number) {
  const [settings] = await tx.select({ encrypted: steadfastCourierConfigs.credentialsEncrypted }).from(steadfastCourierConfigs)
    .where(eq(steadfastCourierConfigs.businessId, businessId));
  if (!settings) throw new ConflictError("Connect the business’s Steadfast merchant account before booking or tracking.");
  try {
    return steadfastCredentialsSchema.parse(JSON.parse(decryptSecret(settings.encrypted)));
  } catch {
    throw new ConflictError("The stored Steadfast credentials could not be read. Reconnect the merchant account.");
  }
}

function lockShipment(tx: Tx, businessId: number, saleId: number) {
  return tx.select().from(saleShipments).where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, saleId))).for("update");
}

async function lockShipmentForTimeline(tx: Tx, businessId: number, saleId: number) {
  // Timeline inserts need a share lock on the sale. Take it before the
  // shipment lock, matching the order used for fulfillment and booking.
  await tx.select({ id: sales.id }).from(sales)
    .where(and(eq(sales.businessId, businessId), eq(sales.id, saleId))).for("key share");
  return lockShipment(tx, businessId, saleId);
}

function recipientFor(sale: Awaited<ReturnType<typeof getEditableSaleInTx>>) {
  const recipient_name = sale.shippingName?.trim() ?? "";
  const recipient_phone = (sale.shippingPhone ?? "").replace(/[\s()-]/g, "").replace(/^(?:\+?88)(?=01)/, "");
  const recipient_address = [sale.shippingAddress, sale.shippingArea, sale.shippingCity].filter(Boolean).join(", ").trim();
  if (!recipient_name || recipient_name.length > 100 || !/^01\d{9}$/.test(recipient_phone)
    || recipient_address.length < 5 || recipient_address.length > 250) {
    throw new BadRequestError("Steadfast needs the order’s recipient name, Bangladeshi mobile number and delivery address (up to 250 characters).");
  }
  const cod_amount = sale.paymentStatus === "paid" ? 0 : Number(sale.dueAmount ?? 0);
  if ((sale.paymentStatus !== "paid" && sale.dueAmount === null) || !Number.isFinite(cod_amount) || cod_amount < 0) {
    throw new ConflictError("The order has an invalid balance for courier collection.");
  }
  const note = sale.deliveryInstructions?.trim().slice(0, 250);
  return { recipient_name, recipient_phone, recipient_address, cod_amount, ...(note && { note }) };
}

export async function bookSteadfastOrder(businessId: number, orderId: number, actorUserId: number) {
  const claim = await db.transaction(async (tx) => {
    const sale = await getEditableSaleInTx(tx, businessId, orderId);
    const [existing] = await lockShipment(tx, businessId, orderId);
    if (existing?.courierProvider === "steadfast" && existing.courierBookingState === "booked") return { reused: true, existing } as const;
    if (existing && existing.courierBookingState !== "rejected") {
      throw new ConflictError(existing.courierProvider
        ? "A Steadfast booking is already in progress or awaiting confirmation. Check the booking status first."
        : "This order already has a shipment.");
    }
    if (sale.fulfillmentStatus !== "ready_to_ship") throw new ConflictError("Mark the order ready to ship before booking a courier.");
    const [parcel] = await tx.select({ id: salePackages.id }).from(salePackages)
      .where(and(eq(salePackages.businessId, businessId), eq(salePackages.saleId, orderId))).limit(1);
    if (!parcel) throw new ConflictError("Record a package before booking a courier.");
    const recipient = recipientFor(sale);
    const credentials = await getCredentials(tx, businessId);
    const invoice = existing?.courierInvoice ?? `EZ-${businessId}-${orderId}-${randomBytes(5).toString("hex")}`;
    const fields = {
      courierName: "Steadfast", courierProvider: "steadfast" as const, courierBookingState: "booking" as const,
      courierBookingAt: new Date(), courierInvoice: invoice, courierCodAmount: recipient.cod_amount, updatedAt: new Date(),
    };
    const [shipment] = existing
      ? await tx.update(saleShipments).set(fields).where(eq(saleShipments.id, existing.id)).returning()
      : await tx.insert(saleShipments).values({ businessId, saleId: orderId, ...fields }).returning();
    return { reused: false, shipmentId: shipment!.id, credentials, booking: { invoice, ...recipient } } as const;
  });
  if (claim.reused) return claim.existing;

  const result = await bookSteadfast(claim.credentials, claim.booking).catch(() => ({ kind: "review" } as const));
  const shipment = await db.transaction(async (tx) => {
    const [current] = await lockShipmentForTimeline(tx, businessId, orderId);
    if (!current || current.id !== claim.shipmentId) throw new ConflictError("The local courier booking has changed.");
    if (current.courierBookingState === "booked") {
      // The callback may have confirmed the booking ahead of the API response.
      if (result.kind === "booked" && !current.trackingNumber
        && (!current.courierConsignmentId || current.courierConsignmentId === result.data.consignment_id)) {
        const [updated] = await tx.update(saleShipments).set({
          courierConsignmentId: result.data.consignment_id, trackingNumber: result.data.tracking_code, updatedAt: new Date(),
        }).where(eq(saleShipments.id, current.id)).returning();
        return updated!;
      }
      return current;
    }
    const booked = result.kind === "booked";
    const [updated] = await tx.update(saleShipments).set({
      courierBookingState: result.kind, updatedAt: new Date(),
      ...(booked && {
        courierConsignmentId: result.data.consignment_id, trackingNumber: result.data.tracking_code,
        courierStatus: result.data.status ?? null, courierCheckedAt: new Date(), referenceUrl: STEADFAST_TRACKING_PAGE,
      }),
    }).where(eq(saleShipments.id, current.id)).returning();
    await recordOrderEventInTx(tx, { businessId, saleId: orderId, actorUserId,
      eventType: booked ? "courier_booked" : result.kind === "rejected" ? "courier_booking_rejected" : "courier_booking_review",
      metadata: { provider: "steadfast", invoice: claim.booking.invoice, ...(booked && { consignmentId: result.data.consignment_id }) },
    });
    return updated!;
  });
  publishRealtime(businessId, null, { kind: "order.updated", saleId: orderId });
  if (shipment.courierBookingState === "rejected") throw new ConflictError("Steadfast rejected the booking. Check the merchant credentials and order delivery details.");
  if (shipment.courierBookingState !== "booked") throw new ConflictError("Steadfast did not confirm the booking. Check its status before attempting another shipment.");
  return shipment;
}

export async function refreshSteadfastOrder(businessId: number, orderId: number, actorUserId: number) {
  const claim = await db.transaction(async (tx) => {
    const [shipment] = await lockShipment(tx, businessId, orderId);
    if (!shipment || shipment.courierProvider !== "steadfast" || !shipment.courierInvoice) throw new NotFoundError("Steadfast shipment not found.");
    if (shipment.courierBookingState === "rejected") throw new ConflictError("This booking was rejected. Submit the booking again after correcting the issue.");
    const requestedAt = new Date();
    if (shipment.courierBookingState === "booking" && shipment.courierBookingAt
      && requestedAt.getTime() - shipment.courierBookingAt.getTime() < BOOKING_SETTLE_MS) {
      throw new ConflictError("The booking request is still in progress. Check again shortly.");
    }
    const cached = shipment.courierBookingState === "booked" && shipment.courierCheckedAt !== null
      && requestedAt.getTime() - shipment.courierCheckedAt.getTime() < TRACKING_REFRESH_MS;
    if (cached) return { cached: true, shipment } as const;
    return { cached: false, shipment, requestedAt, credentials: await getCredentials(tx, businessId), invoice: shipment.courierInvoice } as const;
  });
  if (claim.cached) return claim.shipment;

  const carrierStatus = await checkSteadfast(claim.credentials, { consignmentId: claim.shipment.courierConsignmentId, invoice: claim.invoice })
    .catch(() => { throw new ConflictError("Steadfast tracking is unavailable. Try again shortly."); });
  if (!carrierStatus || (claim.shipment.courierBookingState !== "booked" && carrierStatus.startsWith("unknown"))) {
    throw new ConflictError("Steadfast has not confirmed this invoice. Check the merchant portal before arranging another shipment.");
  }
  const returnStatus = steadfastReturnStatus(carrierStatus) ?? (claim.shipment.courierConsignmentId && isReturning(carrierStatus)
    ? await checkSteadfastReturn(claim.credentials, claim.shipment.courierConsignmentId, claim.invoice).catch(() => null)
    : null);
  const updated = await db.transaction(async (tx) => {
    const [current] = await lockShipmentForTimeline(tx, businessId, orderId);
    if (!current || current.courierInvoice !== claim.invoice) throw new NotFoundError("Steadfast shipment not found.");
    if (current.courierCheckedAt && current.courierCheckedAt >= claim.requestedAt) return current;
    const recovered = current.courierBookingState !== "booked";
    const nextStatus = steadfastReturnStatus(carrierStatus) ? current.courierStatus : carrierStatus;
    const nextReturn = advanceReturn(current.courierReturnStatus, returnStatus);
    const [shipment] = await tx.update(saleShipments).set({
      courierBookingState: "booked", courierStatus: nextStatus, courierReturnStatus: nextReturn, courierCheckedAt: new Date(), updatedAt: new Date(),
      referenceUrl: STEADFAST_TRACKING_PAGE,
    }).where(eq(saleShipments.id, current.id)).returning();
    if (recovered || current.courierStatus !== nextStatus) await recordOrderEventInTx(tx, {
      businessId, saleId: orderId, actorUserId, eventType: recovered ? "courier_booking_recovered" : "courier_status_updated",
      previousStatus: current.courierStatus, newStatus: nextStatus, metadata: { provider: "steadfast", invoice: claim.invoice },
    });
    if (nextReturn !== current.courierReturnStatus) await recordOrderEventInTx(tx, {
      businessId, saleId: orderId, actorUserId, eventType: "courier_return_updated",
      previousStatus: current.courierReturnStatus, newStatus: nextReturn, metadata: { provider: "steadfast", invoice: claim.invoice },
    });
    return shipment!;
  });
  publishRealtime(businessId, null, { kind: "order.updated", saleId: orderId });
  return updated;
}

function isReturning(status: string | null) {
  return status === "cancelled" || status === "partial_delivered";
}

function advanceReturn(current: string | null, incoming: string | null) {
  if (!incoming || current?.endsWith("_received")) return current;
  if (current?.endsWith("_rider_assigned") && incoming.endsWith("_processing")) return current;
  return incoming;
}

export async function processSteadfastWebhook(businessId: number, authorization: string | undefined, body: unknown) {
  const token = /^Bearer ([a-f0-9]{64})$/i.exec(authorization ?? "")?.[1];
  if (!token) throw new UnauthorizedError("Invalid Steadfast webhook token.");
  const digest = createHash("sha256").update(token).digest();
  const [config] = await db.select({
    hash: steadfastCourierConfigs.webhookTokenHash,
    encrypted: steadfastCourierConfigs.credentialsEncrypted,
  }).from(steadfastCourierConfigs).where(eq(steadfastCourierConfigs.businessId, businessId));
  if (!config?.hash || !timingSafeEqual(digest, Buffer.from(config.hash, "hex"))) {
    throw new UnauthorizedError("Invalid Steadfast webhook token.");
  }

  const parsed = steadfastWebhookSchema.safeParse(body);
  const type = body && typeof body === "object" && "notification_type" in body ? body.notification_type : undefined;
  // Account-level notifications such as payouts and return lists cannot be applied to an individual shipment.
  if (type !== undefined && type !== "delivery_status" && type !== "tracking_update" && type !== "return_list_accepted") return;
  if (!parsed.success) {
    if (type === "return_list_accepted") return;
    throw new BadRequestError("Invalid Steadfast shipment update.");
  }
  const event = parsed.data;
  const [match] = await db.select().from(saleShipments).where(and(
    eq(saleShipments.businessId, businessId), eq(saleShipments.courierProvider, "steadfast"), eq(saleShipments.courierInvoice, event.invoice),
  ));
  if (!match || match.courierBookingState === "rejected"
    || (match.courierConsignmentId && match.courierConsignmentId !== event.consignment_id)) return;

  const at = event.updated_at;
  const returnInStatus = steadfastReturnStatus(event.status);
  const incomingStatus = returnInStatus ? null : event.status;
  let incomingReturn = steadfastReturnStatus(event.return_status) ?? returnInStatus;
  if (!incomingReturn && (type === "tracking_update" || type === "return_list_accepted")
    && (!match.courierTrackingEventAt || at > match.courierTrackingEventAt)
    && !match.courierReturnStatus?.endsWith("_received")) {
    const credentials = steadfastCredentialsSchema.parse(JSON.parse(decryptSecret(config.encrypted)));
    incomingReturn = await checkSteadfastReturn(credentials, event.consignment_id, event.invoice);
  }

  const changed = await db.transaction(async (tx) => {
    // Fulfillment and handoff acquire the sale lock before the shipment lock.
    const [sale] = await tx.select({
      status: sales.status, fulfillment: sales.fulfillmentStatus, pickupStorefrontId: sales.pickupStorefrontId,
    }).from(sales).where(and(eq(sales.businessId, businessId), eq(sales.id, match.saleId))).for("update");
    if (!sale) return false;
    const [current] = await lockShipment(tx, businessId, match.saleId);
    if (!current || current.courierInvoice !== event.invoice || current.courierBookingState === "rejected"
      || (current.courierConsignmentId && current.courierConsignmentId !== event.consignment_id)) return false;

    const freshStatus = Boolean(incomingStatus && (!current.courierStatusEventAt || at > current.courierStatusEventAt));
    const freshReturn = Boolean(incomingReturn && (!current.courierReturnEventAt || at > current.courierReturnEventAt));
    const freshTracking = Boolean((event.tracking_message || event.tracking_code || type === "tracking_update" || type === "return_list_accepted")
      && (!current.courierTrackingEventAt || at > current.courierTrackingEventAt));
    if (!freshStatus && !freshReturn && !freshTracking) return false;

    const nextStatus = freshStatus ? incomingStatus! : current.courierStatus;
    const nextReturn = freshReturn ? advanceReturn(current.courierReturnStatus, incomingReturn) : current.courierReturnStatus;
    const canFulfill = sale.status === "completed" && sale.pickupStorefrontId === null;
    const canShip = canFulfill && sale.fulfillment === "ready_to_ship";
    const deliver = freshStatus && nextStatus === "delivered" && !nextReturn && canFulfill && (canShip || sale.fulfillment === "shipped");
    const failed = (freshStatus && nextStatus === "cancelled") || (nextReturn !== current.courierReturnStatus && nextReturn?.startsWith("cancelled_"));
    const now = new Date();
    await tx.update(saleShipments).set({
      courierBookingState: "booked", courierConsignmentId: event.consignment_id, referenceUrl: STEADFAST_TRACKING_PAGE,
      ...(freshStatus && { courierStatus: nextStatus, courierStatusEventAt: at }),
      ...(freshReturn && { courierReturnStatus: nextReturn, courierReturnEventAt: at }),
      ...(freshTracking && {
        courierTrackingEventAt: at,
        ...(event.tracking_message && { courierTrackingMessage: event.tracking_message }),
        ...(!current.trackingNumber && event.tracking_code && { trackingNumber: event.tracking_code }),
      }),
      ...(deliver ? { status: "delivered", shipmentDate: current.shipmentDate ?? at }
        : failed && current.status !== "delivered" ? { status: "failed" } : {}),
      courierCheckedAt: now, updatedAt: now,
    }).where(eq(saleShipments.id, current.id));

    const audit = {
      businessId, saleId: current.saleId, actorType: "integration" as const, actorLabel: "Steadfast",
      metadata: { provider: "steadfast", consignmentId: event.consignment_id, occurredAt: at.toISOString() },
    };
    if (current.courierBookingState !== "booked") await recordOrderEventInTx(tx, { ...audit, eventType: "courier_booking_recovered" });
    if (nextStatus !== current.courierStatus) await recordOrderEventInTx(tx, {
      ...audit, eventType: "courier_status_updated", previousStatus: current.courierStatus, newStatus: nextStatus,
    });
    if (nextReturn !== current.courierReturnStatus) await recordOrderEventInTx(tx, {
      ...audit, eventType: "courier_return_updated", previousStatus: current.courierReturnStatus, newStatus: nextReturn,
    });
    if (freshTracking && event.tracking_message && event.tracking_message !== current.courierTrackingMessage) {
      await recordOrderEventInTx(tx, { ...audit, eventType: "courier_tracking_updated", note: event.tracking_message });
    }
    if (deliver) {
      if (canShip) await applyFulfillmentTransitionInTx(tx, businessId, current.saleId, "shipped", audit);
      await applyFulfillmentTransitionInTx(tx, businessId, current.saleId, "delivered", audit);
    }
    return true;
  });
  if (changed) publishRealtime(businessId, null, { kind: "order.updated", saleId: match.saleId });
}

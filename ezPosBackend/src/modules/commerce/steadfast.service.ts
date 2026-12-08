import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { salePackages } from "../../db/schema/salePackages.js";
import { steadfastCourierConfigs } from "../../db/schema/steadfastCourierConfigs.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { decryptSecret, encryptSecret } from "../../utils/encryption.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { getEditableSaleInTx } from "./fulfillment.service.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { bookSteadfast, checkSteadfast, STEADFAST_TRACKING_PAGE, steadfastCredentialsSchema, type SteadfastCredentials } from "./steadfast.client.js";

const TRACKING_REFRESH_MS = 60_000;
const BOOKING_SETTLE_MS = 30_000;

export async function saveSteadfastCredentials(businessId: number, actorUserId: number, credentials: SteadfastCredentials) {
  const credentialsEncrypted = encryptSecret(JSON.stringify(credentials));
  await db.transaction(async (tx) => {
    await tx.insert(steadfastCourierConfigs).values({ businessId, credentialsEncrypted })
      .onConflictDoUpdate({ target: steadfastCourierConfigs.businessId, set: { credentialsEncrypted, updatedAt: new Date() } });
    await recordAuditInTx(tx, { businessId, actorUserId, action: "courier.steadfast.configured", entityType: "courier_config", entityId: businessId });
  });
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
    if (sale.channel !== "custom_storefront" && sale.channel !== "woocommerce") throw new ConflictError("Courier bookings are available for online orders.");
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
    const [current] = await lockShipment(tx, businessId, orderId);
    if (!current || current.id !== claim.shipmentId) throw new ConflictError("The local courier booking has changed.");
    if (current.courierBookingState === "booked") return current;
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
  const updated = await db.transaction(async (tx) => {
    const [current] = await lockShipment(tx, businessId, orderId);
    if (!current || current.courierInvoice !== claim.invoice) throw new NotFoundError("Steadfast shipment not found.");
    if (current.courierCheckedAt && current.courierCheckedAt >= claim.requestedAt) return current;
    const recovered = current.courierBookingState !== "booked";
    const [shipment] = await tx.update(saleShipments).set({
      courierBookingState: "booked", courierStatus: carrierStatus, courierCheckedAt: new Date(), updatedAt: new Date(),
      referenceUrl: STEADFAST_TRACKING_PAGE,
    }).where(eq(saleShipments.id, current.id)).returning();
    if (recovered || current.courierStatus !== carrierStatus) await recordOrderEventInTx(tx, {
      businessId, saleId: orderId, actorUserId, eventType: recovered ? "courier_booking_recovered" : "courier_status_updated",
      previousStatus: current.courierStatus, newStatus: carrierStatus, metadata: { provider: "steadfast", invoice: claim.invoice },
    });
    return shipment!;
  });
  publishRealtime(businessId, null, { kind: "order.updated", saleId: orderId });
  return updated;
}

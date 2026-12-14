import { storefrontPath } from "./requestContract.js";
import type { Request, Response } from "express";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { integrationPaused } from "../../config/integrationStops.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { lockOnlineCheckout } from "../businesses/checkoutAccess.js";
import { getOnlineAvailability } from "../commerce/reservations.service.js";
import {
  createOnlineOrder,
  OnlineOrderTotalChanged,
  type CreateOnlineOrderInput,
} from "../commerce/orders.service.js";
import { readPolicy } from "../integrations/channelPolicy.js";
import { websiteGateway } from "../../services/payments/websiteGateway.js";
import { initiateOrderPayment } from "../commerce/orderPayments.service.js";
import { quoteReceipt } from "./quoteReceipt.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const line = z
  .object({
    variantId: z.number().int().positive().max(2147483647),
    quantity: z.number().int().positive().max(999),
  })
  .strict();
const schema = z
  .object({
    customer: z
      .object({
        name: z.string().trim().min(1).max(150),
        email: z.string().email().max(255).optional(),
        phone: z.string().trim().min(3).max(20),
        address: z.string().trim().min(3).max(500),
      })
      .strict(),
    paymentMethod: z.enum(["cod", "sslcommerz"]),
    payShipmentOrderId: z.number().int().positive().max(2147483647).optional(),
    lines: z.array(line).min(1).max(200),
    shippingArea: z.string().trim().min(1).max(100).optional(),
    couponCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9_-]{3,32}$/)
      .optional(),
    reviewedTotal: z.number().positive().optional(),
    quoteToken: z.string().max(100).optional(),
  })
  .strict();
async function status(tx: Tx, business: number, site: number, id: string) {
  const result = await tx.execute<{
    orderId: number;
    invoiceNumber: string;
    locationId: number;
    total: number;
    deliveryFee: number;
    status: string;
    paymentStatus: string;
    expiresAt: string | null;
  }>(sql`SELECT s.gateway_expires_at AS "expiresAt",s.id AS "orderId",s.invoice_number AS "invoiceNumber",s.location_id AS "locationId",
   s.status,s.payment_status AS "paymentStatus",s.fulfillment_status AS "fulfillmentStatus",s.final_total::float8 total,
   s.delivery_fee::float8 AS "deliveryFee",CASE WHEN s.status='cancelled' THEN 0 ELSE s.due_amount::float8 END AS "amountDue",
   (SELECT jsonb_agg(jsonb_build_object('saleItemId',i.id,'variantId',i.variant_id,'quantity',i.quantity) ORDER BY i.id) FROM sale_items i WHERE i.sale_id=s.id) items,
   (SELECT coalesce(sum(r.refund_total),0) FROM sale_refunds r WHERE r.sale_id=s.id) AS "refundedTotal"
 FROM channel_shipments p JOIN sales s ON p.sale_id=s.id AND s.business_id=p.business_id
 WHERE p.checkout_id=${id} AND s.business_id=${business} AND s.integration_id=${site} AND s.channel='custom_storefront'
 ORDER BY p.position`);
  if (!result.rowCount) throw new NotFoundError("Checkout not found.");
  return result.rows;
}

// Route in the owner's priority order. For a submission we lock all candidate
// stock in database order, then reprice and compare the complete shipment plan.
// Each child uses normal sale, ledger, delivery, return and cancellation paths.
export async function splitCheckout(req: Request, res: Response) {
  const { businessId, integrationId, keyId } = req.storefront!;
  res.set("Cache-Control", "no-store");
  if (!integrationId)
    return res.status(403).json({ success: false, message: "Choose a dedicated website key." });
  try {
    if (req.method === "GET") {
      const id = z.string().uuid().safeParse(req.params.checkoutId);
      if (!id.success) throw new BadRequestError("Invalid checkout ID.");
      const shipments = await db.transaction((tx) => status(tx, businessId, integrationId, id.data));
      return res.json({ success: true, data: { checkoutId: id.data, shipments, currency: "BDT" } });
    }
    if (integrationPaused("ORDERS", businessId))
      return res.status(503).json({ success: false, message: "Ordering is paused." });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success)
      throw new BadRequestError(
        "Use COD or SSLCommerz, a buyer name, phone, delivery address and valid items.",
      );
    const preview = storefrontPath(req).endsWith("/quote");
    const { quoteToken, reviewedTotal, payShipmentOrderId, ...cart } = parsed.data;
    const prepaid = cart.paymentMethod === "sslcommerz";
    if (payShipmentOrderId && (!prepaid || preview))
      throw new BadRequestError("Choose a shipment after reserving the prepaid order.");
    if (prepaid && !req.storefront!.scopes.includes("payments:write"))
      return res.status(403).json({ success: false, message: "Payment permission required." });
    const origin = prepaid
      ? ((await readPolicy(db, businessId, integrationId))?.checkout?.returnOrigin ?? undefined)
      : undefined;
    if (prepaid && (!origin || !cart.customer.email))
      throw new BadRequestError("Configure the website return address and provide a buyer email.");
    const account = prepaid ? (await websiteGateway(businessId)).name : undefined;
    const reference = req.get("Idempotency-Key")?.trim() ?? "";
    if (!preview && (!quoteToken || !reviewedTotal || reference.length < 8 || reference.length > 120))
      throw new BadRequestError(
        "Review a split quote and send a checkout reference of 8–120 characters.",
      );
    const needed = new Map<number, number>();
    for (const item of cart.lines) {
      const qty = (needed.get(item.variantId) ?? 0) + item.quantity;
      if (qty > 999) throw new BadRequestError("Maximum 999 units per variant.");
      needed.set(item.variantId, qty);
    }
    cart.lines = Array.from(needed, ([variantId, quantity]) => ({ variantId, quantity })).sort(
      (a, b) => a.variantId - b.variantId,
    );
    const proof = quoteReceipt(keyId, { integrationId, cart, kind: "split", account, origin });
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ cart, reviewedTotal, account, origin }))
      .digest("hex");
    const result = await db.transaction(async (tx) => {
      const access = { kind: "storefrontApi" as const, keyId };
      await lockOnlineCheckout(tx, businessId, access, integrationId);
      if (prepaid)
        await lockOnlineCheckout(tx, businessId, { ...access, scope: "payments:write" }, integrationId);
      if (!preview) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${"split:" + integrationId + ":" + reference},0))`,
        );
        const {
          rows: [old],
        } = await tx.execute<{ id: string; fingerprint: string; total: number }>(
          sql`SELECT id,fingerprint,total::float8 FROM channel_checkouts WHERE integration_id=${integrationId} AND business_id=${businessId} AND reference=${reference}`,
        );
        if (old) {
          if (fingerprint !== old.fingerprint)
            throw new ConflictError("This checkout ID has already been used for another cart.");
          return {
            checkoutId: old.id,
            total: old.total,
            duplicated: true,
            shipments: await status(tx, businessId, integrationId, old.id),
          };
        }
      }
      if (payShipmentOrderId)
        throw new ConflictError("Reserve the checkout first and reuse its original reference.");
      const policy = await readPolicy(tx, businessId, integrationId);
      if (!policy?.checkout?.branches.length)
        throw new ConflictError("The site owner must enable additional stock locations.");
      const locations = [policy.location_id, ...policy.checkout.branches];
      const variants = cart.lines.map((l) => l.variantId);
      if (!preview)
        await tx.execute(sql`SELECT id FROM inventory_stock WHERE business_id=${businessId}
     AND location_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(locations)}::jsonb)::int)
     AND variant_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(variants)}::jsonb)::int)
     ORDER BY id FOR UPDATE`);
      const plans: { input: CreateOnlineOrderInput; quote: OnlineOrderTotalChanged["quote"] }[] = [];
      const id = randomUUID();
      for (const locationId of locations) {
        if (!needed.size) break;
        const available = await getOnlineAvailability(
          businessId,
          locationId,
          integrationId,
          variants,
          tx,
          { websiteOnly: true },
        );
        const lines: z.infer<typeof line>[] = [];
        for (const variantId of variants) {
          const remaining = needed.get(variantId) ?? 0;
          const quantity = Math.min(remaining, available.get(variantId) ?? 0);
          if (!quantity) continue;
          lines.push({ variantId, quantity });
          if (quantity === remaining) needed.delete(variantId);
          else needed.set(variantId, remaining - quantity);
        }
        if (!lines.length) continue;
        const input: CreateOnlineOrderInput = {
          businessId,
          integrationId,
          locationId,
          onlineAccess: access,
          splitPart: true,
          channel: "custom_storefront",
          customer: cart.customer,
          paymentMethod: cart.paymentMethod,
          apiGatewayOrigin: origin,
          apiGatewayAccount: account,
          shippingArea: cart.shippingArea,
          couponCode: cart.couponCode,
          lines,
          requestHash: fingerprint,
          idempotencyKey: "split:" + id + ":" + locationId,
          note: "Split checkout " + id,
        };
        try {
          await createOnlineOrder({ ...input, quoteOnly: true }, tx);
          throw new Error("Expected a quote.");
        } catch (error) {
          if (!(error instanceof OnlineOrderTotalChanged)) throw error;
          plans.push({ input, quote: error.quote });
        }
      }
      if (needed.size)
        throw new ConflictError("Insufficient stock across the selected branches. Refresh the cart.");
      const shipments = plans.map((plan) => ({ ...plan.quote, items: plan.input.lines }));
      const total = plans.reduce((n, p) => n + Math.round(p.quote.total * 100), 0) / 100;
      const snapshot = { shipments, total, ...(prepaid ? { paymentPlan: "per_shipment" } : {}) };
      if (preview) return { ...snapshot, ...proof.issue(snapshot), reserved: false };
      if (total !== reviewedTotal || !proof.matches(quoteToken, snapshot))
        throw new ConflictError(
          "Stock routing, fees or prices changed, or the quote expired. Review a new quote.",
        );
      await tx.execute(
        sql`INSERT INTO channel_checkouts(id,business_id,integration_id,reference,fingerprint,total) VALUES(${id},${businessId},${integrationId},${reference},${fingerprint},${total})`,
      );
      for (const [position, plan] of plans.entries()) {
        const order = await createOnlineOrder(
          {
            ...plan.input,
            reviewedTotal: plan.quote.total,
            acceptsQuote: (s) => JSON.stringify(s) === JSON.stringify(plan.quote),
          },
          tx,
        );
        await tx.execute(
          sql`INSERT INTO channel_shipments(checkout_id,business_id,sale_id,position) VALUES(${id},${businessId},${order.saleId},${position})`,
        );
      }
      return {
        checkoutId: id,
        total,
        duplicated: false,
        shipments: await status(tx, businessId, integrationId, id),
      };
    });
    let payment;
    // Reserve the entire plan first. A payment request can only target an
    // existing invoice in the original cart, after explicit buyer action.
    if (payShipmentOrderId && origin && result.checkoutId !== undefined) {
      const row = result.shipments.find((s) => "orderId" in s && s.orderId === payShipmentOrderId);
      if (
        !row ||
        !("orderId" in row) ||
        row.status !== "pending" ||
        row.paymentStatus === "paid" ||
        !row.expiresAt
      )
        throw new ConflictError("Select an unpaid, pending shipment from this checkout.");
      const session = await initiateOrderPayment(
        {
          businessId,
          integrationId,
          customer: cart.customer,
          channel: "custom_storefront",
          storefrontId: null,
          returnOrigin: origin,
          apiGatewayOrigin: origin,
          apiGatewayAccount: account,
          onlineAccess: { kind: "storefrontApi", keyId },
          paymentMethod: cart.paymentMethod,
          splitPart: true,
          locationId: row.locationId,
          lines: cart.lines,
          idempotencyKey: "split:" + result.checkoutId + ":" + row.locationId,
        },
        {
          saleId: row.orderId,
          invoiceNumber: row.invoiceNumber,
          status: "pending",
          total: row.total,
          deliveryFee: row.deliveryFee,
          currency: "BDT",
          duplicated: true,
        },
      );
      payment = {
        orderId: row.orderId,
        amount: session.amount,
        gatewayUrl: session.gatewayUrl,
        expiresAt: row.expiresAt,
      };
    }
    return res.status(preview ? 200 : 201).json({
      success: true,
      data: {
        ...result,
        currency: "BDT",
        ...(prepaid ? { paymentPlan: "per_shipment", payment } : {}),
      },
    });
  } catch (error) {
    sendSafeError(res, error, "Unable to route the split order.");
  }
}

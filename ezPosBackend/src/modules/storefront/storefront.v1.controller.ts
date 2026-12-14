import { inventoryQuery, validCatalogQuery, storefrontPath } from "./requestContract.js";
import { websiteGateway } from "../../services/payments/websiteGateway.js";
import { initiateOrderPayment } from "../commerce/orderPayments.service.js";
import { readPolicy } from "../integrations/channelPolicy.js";
import type { CreateOnlineOrderInput } from "../commerce/orders.service.js";
import { lockOnlineCheckout } from "../businesses/checkoutAccess.js";
import { quoteReceipt } from "./quoteReceipt.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { integrationPaused } from "../../config/integrationStops.js";
import type { Request, Response } from "express";
import { createHash } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { sales } from "../../db/schema/sales.js";
import { db } from "../../db/schema/index.js";
import {
  getStorefrontProduct,
  listStorefrontBrands,
  listStorefrontCategories,
  listStorefrontProducts,
  resolveKeyLocation,
} from "./storefront.catalog.service.js";
import {
  cancelOnlineOrderInTx,
  createOnlineOrder,
  OnlineOrderTotalChanged,
} from "../commerce/orders.service.js";
import { getOnlineAvailability } from "../commerce/reservations.service.js";
import { sendSafeError } from "../../utils/safeError.js";

function ctx(req: Request) {
  return req.storefront!;
}

export async function getProducts(req: Request, res: Response) {
  try {
    if (!validCatalogQuery(req,res)) return;
    const result = await listStorefrontProducts(ctx(req), {
      search: typeof req.query.search === "string" ? req.query.search : undefined,
      categoryId: req.query.categoryId ? Number(req.query.categoryId) : undefined,
      brandId: req.query.brandId ? Number(req.query.brandId) : undefined,
      sort:
        typeof req.query.sort === "string"
          ? ["newest", "price_asc", "price_desc", "name"].includes(req.query.sort)
            ? (req.query.sort as "newest" | "price_asc" | "price_desc" | "name")
            : undefined
          : undefined,
      page: req.query.page ? Number(req.query.page) : undefined,
      pageSize: req.query.pageSize ? Number(req.query.pageSize) : undefined,
    });
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    sendSafeError(res, err, "Unable to load products right now.");
  }
}

export async function getProductDetail(req: Request, res: Response) {
  const productId = Number(req.params.productId);
  if (!Number.isInteger(productId) || productId <= 0 || productId > 2147483647) {
    return res.status(400).json({ success: false, message: "A valid product ID is required." });
  }
  try {
    const product = await getStorefrontProduct(ctx(req), productId);
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found." });
    }
    res.status(200).json({ success: true, data: product });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the product right now.");
  }
}

export async function getCategories(req: Request, res: Response) {
  try {
    res.status(200).json({
      success: true,
      data: await listStorefrontCategories(ctx(req)),
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load categories right now.");
  }
}

export async function getBrands(req: Request, res: Response) {
  try {
    res.status(200).json({
      success: true,
      data: await listStorefrontBrands(ctx(req)),
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load brands right now.");
  }
}

export async function getAvailability(req: Request, res: Response) {
  const query = inventoryQuery(req, res);
  if (!query) return;
  const {variantIds, truncated} = query;
  try {
    const locationId = await resolveKeyLocation(ctx(req).businessId, ctx(req).integrationId);
    if (!locationId) {
      return res.status(200).json({ success: true, data: { availability: {} } });
    }
    const availability = await getOnlineAvailability(
      ctx(req).businessId,
      locationId,
      ctx(req).integrationId,
      variantIds,
      db,
      { websiteOnly: true },
    );
    res.status(200).json({
      success: true,
      data: { availability: Object.fromEntries(availability), truncated },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load availability right now.");
  }
}

export async function shippingOptions(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  try {
    const policy = await readPolicy(db, ctx(req).businessId, ctx(req).integrationId);
    const checkout = policy?.checkout;
    const zones = checkout?.zones ?? [];
    return res.json({
      success: true,
      data: {
        currency: "BDT",
        zones,
        standard: zones.length
          ? null
          : { fee: checkout?.deliveryFee ?? 0, freeFrom: checkout?.freeFrom ?? null },
      },
    });
  } catch (error) {
    sendSafeError(res, error, "Unable to read delivery areas.");
  }
}
const createOrderSchema = z.object({
  shippingArea: z.string().trim().min(1).max(100).optional(),
  couponCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_-]{3,32}$/)
    .optional(),
  quoteToken: z.string().max(100).optional(),
  reviewedTotal: z.number().min(0).multipleOf(0.01).optional(),
  lines: z
    .array(
      z.object({
        variantId: z.number().int().positive().max(2147483647),
        quantity: z.number().int().positive().max(999),
      }),
    )
    .min(1, "An order requires at least one line.")
    .max(200),
  customer: z.object({
    name: z.string().trim().min(1).max(255),
    phone: z.string().trim().max(20).optional(),
    email: z.string().trim().max(255).optional(),
    address: z.string().trim().max(500).optional(),
  }),
  paymentMethod: z.string().trim().max(40).optional(),
  note: z.string().trim().max(1000).optional(),
  externalOrderId: z.string().trim().max(100).optional(),
  locationId: z.number().int().positive().max(2147483647).optional(),
});

export async function createOrder(req: Request, res: Response) {
  if (integrationPaused("ORDERS", ctx(req).businessId)) {
    return res.status(503).json({ success: false, message: "New website orders are paused." });
  }
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: parsed.error.issues[0]?.message ?? "Invalid order data.",
    });
  }
  const summed = new Map<number, number>();
  for (const line of parsed.data.lines) {
    const quantity = (summed.get(line.variantId) ?? 0) + line.quantity;
    if (quantity > 999)
      return res.status(400).json({ success: false, message: "Maximum 999 units per variant." });
    summed.set(line.variantId, quantity);
  }
  const lines = [...summed.entries()]
    .sort(([a], [b]) => a - b)
    .map(([variantId, quantity]) => ({ variantId, quantity }));
  const ignored = [
    ...Object.keys(req.body).filter((k) => !(k in createOrderSchema.shape)),
    ...req.body.lines.flatMap((line: Record<string, unknown>) =>
      Object.keys(line)
        .filter((k) => !["variantId", "quantity"].includes(k))
        .map((k) => "lines." + k),
    ),
    ...Object.keys(req.body.customer)
      .filter((k) => !["name", "email", "address", "phone"].includes(k))
      .map((k) => "customer." + k),
  ];
  const strict = storefrontPath(req).startsWith("/api/v2/");
  if (
    strict &&
    (ignored.length || !["cod", "sslcommerz", undefined].includes(parsed.data.paymentMethod))
  )
    return res
      .status(400)
      .json({ success: false, message: "Choose COD or SSLCommerz and use only supported fields." });
  if (ignored.length) res.set("X-Ezpos-Warning", "unsupported-fields-ignored");
  const quote = storefrontPath(req).endsWith("/quote");
  const prepaid = parsed.data.paymentMethod === "sslcommerz";
  res.set("Cache-Control", "no-store");
  if (!strict && (prepaid || parsed.data.couponCode || parsed.data.shippingArea))
    return res
      .status(400)
      .json({ success: false, message: "Use a reviewed v2 quote for online payment and promotions." });
  if (prepaid && !ctx(req).scopes.includes("payments:write"))
    return res.status(403).json({ success: false, message: "A payments:write secret is required." });
  if (strict && !quote && parsed.data.reviewedTotal === undefined)
    return res.status(400).json({ success: false, message: "Review a quote before checkout." });
  const { quoteToken, reviewedTotal, ...cart } = parsed.data;
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        ...parsed.data,
        quoteToken: undefined,
        lines,
        integrationId: ctx(req).integrationId,
      }),
    )
    .digest("hex");
  const idempotencyKey = String(req.headers["idempotency-key"] ?? "").trim();
  if (!quote && (idempotencyKey.length < 8 || idempotencyKey.length > 120)) {
    return res.status(400).json({
      success: false,
      message: "An Idempotency-Key header (8-120 characters) is required for order submission.",
    });
  }
  let apiGatewayAccount: string | undefined;
  const proof = () =>
    quoteReceipt(ctx(req).keyId, {
      ...cart,
      lines,
      integrationId: ctx(req).integrationId,
      apiGatewayAccount,
    });
  try {
    const source = await resolveKeyLocation(ctx(req).businessId, ctx(req).integrationId);
    if (!source || (parsed.data.locationId && parsed.data.locationId !== source))
      return res
        .status(400)
        .json({ success: false, message: "Choose the assigned active stock location." });
    const checkout = (await readPolicy(db, ctx(req).businessId, ctx(req).integrationId))?.checkout;
    if (
      prepaid &&
      (!checkout?.returnOrigin ||
        !z.string().email().safeParse(parsed.data.customer.email).success ||
        !parsed.data.customer.phone ||
        parsed.data.customer.phone.length < 3)
    )
      return res.status(400).json({
        success: false,
        message: "Enable online payment for the site and supply the buyer’s phone and email.",
      });
    if (prepaid) apiGatewayAccount = (await websiteGateway(ctx(req).businessId)).name;
    if (!strict && checkout && (checkout.deliveryFee || checkout.taxPercent))
      throw new ConflictError("Review delivery and tax using a v2 quote before ordering.");
    const input: CreateOnlineOrderInput = {
      shippingArea: parsed.data.shippingArea,
      couponCode: parsed.data.couponCode,
      apiGatewayAccount,
      apiGatewayOrigin: prepaid ? checkout!.returnOrigin! : undefined,
      requestHash,
      quoteOnly: quote,
      acceptsQuote: strict && !quote ? (snapshot) => proof().matches(quoteToken, snapshot) : undefined,
      onlineAccess: { kind: "storefrontApi", keyId: ctx(req).keyId },
      businessId: ctx(req).businessId,
      channel: "custom_storefront",
      integrationId: ctx(req).integrationId,
      externalOrderId: parsed.data.externalOrderId ?? null,
      locationId: parsed.data.locationId ?? null,
      customer: parsed.data.customer,
      lines,
      idempotencyKey,
      paymentMethod: parsed.data.paymentMethod ?? null,
      reviewedTotal,
      note: parsed.data.note ?? null,
    };
    const order = await createOnlineOrder(input);
    const payment =
      prepaid && order.status === "pending"
        ? await initiateOrderPayment(
            { ...input, storefrontId: null, returnOrigin: checkout!.returnOrigin! },
            order,
          )
        : null;
    const summary = await db.execute<{
      expires: string | null;
      payment: string;
    }>(sql`SELECT s.payment_status payment,
      (SELECT min(expires_at) FROM inventory_reservations r WHERE r.sale_id=s.id AND r.business_id=s.business_id AND r.status='active') expires
      FROM sales s WHERE s.business_id=${ctx(req).businessId} AND s.id=${order.saleId}`);
    res.status(201).json({
      ...(ignored.length ? { warnings: ["Unsupported fields ignored. Only server prices apply."] } : {}),
      success: true,
      message: order.duplicated ? "This order was already submitted." : "Order created.",
      data: {
        ...(payment
          ? {
              payment: {
                gatewayUrl: payment.gatewayUrl,
                amount: payment.amount,
                expiresAt: order.gatewayExpiresAt,
              },
            }
          : {}),
        orderId: order.saleId,
        paymentStatus: summary.rows[0]?.payment,
        reservedUntil: summary.rows[0]?.expires ?? null,
        invoiceNumber: order.invoiceNumber,
        status: order.status,
        total: order.total,
        currency: order.currency,
        duplicated: order.duplicated,
      },
    });
  } catch (err) {
    // Insufficient stock etc. is a client fixable condition.
    if (err instanceof OnlineOrderTotalChanged) {
      if (quote)
        return res.json({
          success: true,
          data: { ...err.quote, ...proof().issue(err.quote), currency: "BDT", reserved: false },
        });
      return res.status(409).json({
        success: false,
        message: strict
          ? "Quote expired or checkout changed. Request and review a fresh quote."
          : err.message,
        quote: err.quote,
      });
    }
    if (err instanceof Error && /insufficient online stock/i.test(err.message)) {
      return res.status(409).json({
        success: false,
        message: err.message,
      });
    }
    if (err instanceof Error && /serial-tracked/i.test(err.message)) {
      return res.status(400).json({ success: false, message: err.message });
    }
    sendSafeError(res, err, "Unable to create the order right now.");
  }
}

export async function getOrderStatus(req: Request, res: Response) {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0 || orderId > 2147483647) {
    return res.status(400).json({ success: false, message: "A valid order ID is required." });
  }
  try {
    const [order] = await db
      .select({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,
        status: sales.status,
        paymentStatus: sales.paymentStatus,
        fulfillmentStatus: sales.fulfillmentStatus,
        total: sales.finalTotal,
        createdAt: sales.createdAt,
      })
      .from(sales)
      .where(
        and(
          eq(sales.id, orderId),
          eq(sales.businessId, ctx(req).businessId),
          // Only storefront-originated orders are visible through the API.
          eq(sales.channel, "custom_storefront"),
          isNull(sales.originStorefrontId),
          ctx(req).integrationId == null
            ? isNull(sales.integrationId)
            : eq(sales.integrationId, ctx(req).integrationId!),
        ),
      )
      .limit(1);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }
    if (storefrontPath(req).startsWith("/api/v2/")) {
      const details = await db.execute(
        sql`SELECT id AS "saleItemId",variant_id AS "variantId",quantity,selling_price AS "unitPrice",line_total AS "lineTotal",discount,tax_amount AS tax FROM sale_items WHERE sale_id=${orderId} AND business_id=${ctx(req).businessId} ORDER BY id`,
      );
      const {
        rows: [payment],
      } = await db.execute(
        sql`SELECT CASE WHEN status='succeeded' AND ${order.status}::text='cancelled' THEN
          CASE WHEN EXISTS(SELECT 1 FROM sale_order_events e WHERE e.sale_id=${orderId} AND e.business_id=${ctx(req).businessId}
            AND e.event_type='ops_resolved' AND e.metadata->>'kind'='capture_review' AND e.metadata->>'action'='refund_verified')
            THEN 'refund_verified' ELSE 'review' END ELSE status END AS status, amount,verified_at AS "verifiedAt" FROM online_order_payments WHERE sale_id=${orderId} AND business_id=${ctx(req).businessId} LIMIT 1`,
      );
      const {
        rows: [refund],
      } = await db.execute(
        sql`SELECT coalesce(sum(refund_total),0) AS amount FROM sale_refunds WHERE sale_id=${orderId} AND business_id=${ctx(req).businessId}`,
      );
      const exchanges = await db.execute(
        sql`SELECT id AS "requestId",status,created_at AS "createdAt",reviewed_at AS "reviewedAt",replacement_sale_id AS "replacementSaleId" FROM channel_exchange_requests WHERE sale_id=${orderId} AND business_id=${ctx(req).businessId} ORDER BY created_at DESC`,
      );
      const [tracking] = await db
        .select({
          courier: saleShipments.courierName,
          number: saleShipments.trackingNumber,
          expectedDelivery: saleShipments.expectedDeliveryDate,
        })
        .from(saleShipments)
        .where(
          and(eq(saleShipments.businessId, ctx(req).businessId), eq(saleShipments.saleId, orderId)),
        );
      const request = await db.execute(
        sql`SELECT 1 FROM sale_order_events WHERE sale_id=${orderId} AND business_id=${ctx(req).businessId} AND event_type='website_return_requested' LIMIT 1`,
      );
      res.set("Cache-Control", "no-store");
      return res.json({
        success: true,
        data: {
          ...order,
          exchanges: exchanges.rows,
          items: details.rows,
          payment: payment ?? null,
          refund,
          currency: "BDT",
          tracking: tracking ?? null,
          returnRequested: !!request.rowCount,
        },
      });
    }
    res.status(200).json({ success: true, data: order });
  } catch (err) {
    sendSafeError(res, err, "Unable to load the order right now.");
  }
}

// The merchant's authenticated server associates the order with the shopper.
// These mutations require a separate opt-in scope, even for existing checkout keys.
export async function manageOrder(req: Request, res: Response) {
  const id = Number(req.params.orderId),
    site = ctx(req),
    businessId = site.businessId;
  const parsed = z
    .object({ reason: z.string().trim().min(3).max(300) })
    .strict()
    .safeParse(req.body);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647 || !parsed.success)
    return res
      .status(400)
      .json({ success: false, message: "Supply an order ID and a reason (3–300 characters)." });
  const cancel = storefrontPath(req).endsWith("/cancel");
  try {
    const data = await db.transaction(async (tx) => {
      await lockOnlineCheckout(
        tx,
        businessId,
        { kind: "storefrontApi", keyId: site.keyId, scope: "orders:manage" },
        site.integrationId,
      );
      const [order] = await tx
        .select({
          status: sales.status,
          payment: sales.paymentStatus,
          fulfillment: sales.fulfillmentStatus,
        })
        .from(sales)
        .where(
          and(
            eq(sales.id, id),
            eq(sales.businessId, businessId),
            eq(sales.channel, "custom_storefront"),
            isNull(sales.originStorefrontId),
            site.integrationId === null
              ? isNull(sales.integrationId)
              : eq(sales.integrationId, site.integrationId),
          ),
        )
        .for("update");
      if (!order) throw new NotFoundError("Order not found.");
      const actor = { actorType: "integration" as const, actorLabel: "Website key " + site.keyId };
      if (cancel) {
        if (order.status === "cancelled") return { orderId: id, status: "cancelled", duplicated: true };
        if (
          order.status !== "pending" ||
          order.payment !== "unpaid" ||
          order.fulfillment !== "unfulfilled"
        )
          throw new ConflictError("Only unfulfilled, unpaid pending orders can be cancelled online.");
        await cancelOnlineOrderInTx(tx, businessId, id, parsed.data.reason, actor);
        return { orderId: id, status: "cancelled", duplicated: false };
      }
      const prior = await tx.execute(
        sql`SELECT 1 FROM sale_order_events WHERE business_id=${businessId} AND sale_id=${id} AND event_type='website_return_requested' LIMIT 1`,
      );
      if (!prior.rowCount) {
        if (
          order.status !== "completed" ||
          !["delivered", "picked_up"].includes(order.fulfillment ?? "")
        )
          throw new ConflictError("Return requests open after completed delivery or pickup.");
        await recordOrderEventInTx(tx, {
          businessId,
          saleId: id,
          ...actor,
          eventType: "website_return_requested",
          note: parsed.data.reason,
          metadata: { keyId: site.keyId },
        });
      }
      return { orderId: id, returnRequested: true, duplicated: !!prior.rowCount };
    });
    res
      .set("Cache-Control", "no-store")
      .status(cancel ? 200 : 202)
      .json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the order.");
  }
}

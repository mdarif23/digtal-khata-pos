import { createHash, randomUUID } from "node:crypto";
import { lockOnlineCheckout } from "../businesses/checkoutAccess.js";
import type { Request, Response } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { getAssignedLocationScope, assertLocationInScope } from "../../middleware/location.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { recordOrderEventInTx } from "../commerce/orderTimeline.service.js";

const id = z.number().int().positive().max(2147483647);
const schema = z
  .object({
    returns: z
      .array(z.object({ saleItemId: id }).strict())
      .min(1)
      .max(50),
    replacements: z
      .array(z.object({ variantId: id, quantity: id.max(999) }).strict())
      .min(1)
      .max(50),
    reason: z.enum(["damaged", "wrong_item", "quality_issue", "customer_request", "other"]),
  })
  .strict();

export async function requestExchange(req: Request, res: Response) {
  const { businessId, integrationId, keyId } = req.storefront!;
  if (!integrationId)
    return res.status(403).json({ success: false, message: "A dedicated website is required." });
  const saleId = Number(req.params.orderId),
    reference = req.get("Idempotency-Key")?.trim() ?? "";
  const parsed = schema.safeParse(req.body);
  if (!id.safeParse(saleId).success || !parsed.success || reference.length < 8 || reference.length > 120)
    return res.status(400).json({
      success: false,
      message: "Supply whole invoice lines, replacements, a reason and an 8–120 character reference.",
    });
  const body = parsed.data;
  const hash = createHash("sha256")
    .update(JSON.stringify({ saleId, ...body }))
    .digest("hex");
  try {
    const data = await db.transaction(async (tx) => {
      await lockOnlineCheckout(
        tx,
        businessId,
        { kind: "storefrontApi", keyId, scope: "orders:manage" },
        integrationId,
      );
      const {
        rows: [order],
      } = await tx.execute<{
        status: string;
        payment: string;
        delivery: string;
      }>(sql`SELECT status,payment_status payment,fulfillment_status delivery FROM sales
       WHERE business_id=${businessId} AND id=${saleId} AND integration_id=${integrationId} AND channel='custom_storefront' AND origin_storefront_id IS NULL FOR UPDATE`);
      if (!order) throw new NotFoundError("Order not found.");
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${"exchange:" + integrationId + ":" + reference},0))`,
      );
      const {
        rows: [prior],
      } = await tx.execute<{ id: string; fingerprint: string; status: string }>(
        sql`SELECT id,fingerprint,status FROM channel_exchange_requests WHERE integration_id=${integrationId} AND reference=${reference}`,
      );
      if (prior) {
        if (prior.fingerprint !== hash) throw new ConflictError("Exchange reference already used.");
        return { requestId: prior.id, status: prior.status, duplicated: true };
      }
      if (
        order.status !== "completed" ||
        order.payment !== "paid" ||
        !["delivered", "picked_up"].includes(order.delivery)
      )
        throw new ConflictError("Exchange requests open after delivery and payment.");
      if (
        (
          await tx.execute(
            sql`SELECT 1 FROM channel_exchange_requests WHERE sale_id=${saleId} AND status='requested'`,
          )
        ).rowCount
      )
        throw new ConflictError("An exchange is already being reviewed.");
      const items =
        await tx.execute(sql`SELECT i.id FROM sale_items i WHERE i.business_id=${businessId} AND i.sale_id=${saleId}
      AND i.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(body.returns.map((x) => x.saleItemId))}::jsonb)::int)
      AND NOT EXISTS (SELECT 1 FROM sale_refund_items r WHERE r.sale_item_id=i.id)`);
      const offers =
        await tx.execute(sql`SELECT v.id FROM product_variants v JOIN products p ON p.id=v.product_id
      LEFT JOIN channel_policies c ON c.integration_id=${integrationId}
      WHERE v.business_id=${businessId} AND p.business_id=v.business_id AND v.status='active' AND p.status='active'
      AND p.product_type='physical' AND p.tracking_type IS DISTINCT FROM 'serial' AND (c.product_ids IS NULL OR p.id=ANY(c.product_ids))
      AND v.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(body.replacements.map((x) => x.variantId))}::jsonb)::int)`);
      if (items.rowCount !== body.returns.length || offers.rowCount !== body.replacements.length)
        throw new BadRequestError(
          "Choose distinct unrefunded lines from this invoice and active replacement variants.",
        );
      const requestId = randomUUID();
      await tx.execute(sql`INSERT INTO channel_exchange_requests(id,business_id,integration_id,sale_id,reference,fingerprint,items,replacements,reason)
      VALUES(${requestId},${businessId},${integrationId},${saleId},${reference},${hash},${JSON.stringify(body.returns)}::jsonb,${JSON.stringify(body.replacements)}::jsonb,${body.reason})`);
      await recordOrderEventInTx(tx, {
        businessId,
        saleId,
        eventType: "website_exchange_requested",
        actorType: "integration",
        actorLabel: "Website key " + keyId,
        note: body.reason,
        metadata: { requestId },
      });
      return { requestId, status: "requested", duplicated: false };
    });
    return res.status(202).json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to request an exchange.");
  }
}

export async function reviewExchanges(req: Request, res: Response) {
  const businessId = getBusinessId(req),
    saleId = Number(req.params.orderId);
  try {
    if (!id.safeParse(saleId).success) throw new BadRequestError("Invalid order.");
    const scope = await getAssignedLocationScope(req);
    const data = await db.transaction(async (tx) => {
      const {
        rows: [sale],
      } = await tx.execute<{ location_id: number }>(
        sql`SELECT location_id FROM sales WHERE id=${saleId} AND business_id=${businessId} FOR UPDATE`,
      );
      if (!sale) throw new NotFoundError("Order not found.");
      assertLocationInScope(sale.location_id, scope);
      if (req.method === "POST") {
        const review = z
          .object({ reason: z.string().trim().min(3).max(300) })
          .strict()
          .safeParse(req.body);
        const request = z.string().uuid().safeParse(req.params.requestId);
        if (!review.success || !request.success)
          throw new BadRequestError("Select a request and explain the decision.");
        const updated =
          await tx.execute(sql`UPDATE channel_exchange_requests SET status='declined',reviewed_at=now(),reviewed_by=${req.user!.id}
       WHERE id=${request.data} AND sale_id=${saleId} AND business_id=${businessId} AND status='requested'`);
        if (!updated.rowCount) throw new ConflictError("Request is no longer open.");
        await recordOrderEventInTx(tx, {
          businessId,
          saleId,
          eventType: "website_exchange_declined",
          actorType: "user",
          actorUserId: req.user!.id,
          note: review.data.reason,
          metadata: { requestId: request.data },
        });
      }
      return (
        await tx.execute(sql`SELECT id AS "websiteExchangeId",items AS returns,
       (SELECT jsonb_agg(line.item || jsonb_build_object('name',concat(p.name,' · ',v.sku,' #',line.item->>'variantId'),'unitPrice',v.selling_price::float8) ORDER BY line.pos)
        FROM jsonb_array_elements(x.replacements) WITH ORDINALITY line(item,pos)
        LEFT JOIN product_variants v ON v.id=(line.item->>'variantId')::int AND v.business_id=x.business_id
        LEFT JOIN products p ON p.id=v.product_id AND p.business_id=x.business_id) AS replacements,
       reason,status,created_at AS "createdAt",replacement_sale_id AS "replacementSaleId" FROM channel_exchange_requests x
       WHERE sale_id=${saleId} AND business_id=${businessId} ORDER BY created_at DESC`)
      ).rows;
    });
    return res.json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to review exchanges.");
  }
}

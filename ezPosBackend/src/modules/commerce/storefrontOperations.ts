import type { Request, Response } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { sales } from "../../db/schema/sales.js";
import { locations } from "../../db/schema/locations.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { readEligibleStock } from "../inventory/batchAvailability.js";
import { totalReservedStockQuantity } from "../sales/posCardStockHolds.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { notifyInTx } from "../../services/notifications.js";
import { sendSafeError } from "../../utils/safeError.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";

async function scope(req: Request) {
  const businessId = getBusinessId(req);
  const accessible = await listAccessibleLocationIds(
    businessId,
    req.user!.id,
    callerHasPermission(req, "*"),
  );
  return { businessId, accessible };
}
export async function stockByBranch(req: Request, res: Response) {
  try {
    const { businessId, accessible } = await scope(req);
    const id = Number(req.params.orderId);
    if (!Number.isSafeInteger(id)) throw new BadRequestError("Choose an order.");
    const [order] = await db
      .select({ id: sales.id })
      .from(sales)
      .where(
        and(eq(sales.businessId, businessId), eq(sales.id, id), inArray(sales.locationId, accessible)),
      );
    if (!order) throw new NotFoundError("Order unavailable.");
    const rows = await db
      .select({
        branch: locations.name,
        locationId: locations.id,
        variantId: inventoryStock.variantId,
        physical: inventoryStock.quantity,
        held: totalReservedStockQuantity,
      })
      .from(inventoryStock)
      .innerJoin(locations, eq(locations.id, inventoryStock.locationId))
      .where(
        and(
          eq(inventoryStock.businessId, businessId),
          inArray(locations.id, accessible),
          sql`${inventoryStock.variantId} in (select variant_id from sale_items where sale_id=${id}
        union select variant_id from inventory_reservations where sale_id=${id})`,
        ),
      )
      .orderBy(locations.id, inventoryStock.variantId);
    const result = [];
    for (const [locationId, lines] of Map.groupBy(rows, (r) => r.locationId)) {
      const eligible = await readEligibleStock(
        db,
        businessId,
        locationId,
        lines.map((r) => r.variantId),
        false,
      );
      for (const r of lines) {
        const physical = Number(r.physical ?? 0),
          held = Number(r.held);
        result.push({
          ...r,
          physical,
          held,
          available: Math.max(0, Math.min(physical, eligible.get(r.variantId) ?? physical) - held),
        });
      }
    }
    res.json({ success: true, data: result });
  } catch (err) {
    sendSafeError(res, err, "Cannot check branch stock.");
  }
}

// Derive work from authoritative records. Escalation never hides a live discrepancy.
export function queue(businessId: number, accessible: number[] | null, id?: number, storeId?:number) {
  return sql`select s.id,s.invoice_number as invoice,s.final_total as total,s.cod_confirm_by as deadline,
    s.assigned_to_user_id as assignee, problem.kind, p.gateway_reference as reference,
    (select e.note from sale_order_events e where e.sale_id=s.id and e.event_type='ops_escalated'
      and e.metadata->>'kind'=problem.kind order by e.id desc limit 1) as escalation
    from sales s left join online_order_payments p on p.sale_id=s.id and p.business_id=s.business_id
    cross join lateral (values
      ('confirmation',s.cod_confirm_by is not null and s.status='pending' and s.cod_confirm_by>now()),
      ('stale_hold',s.status='pending' and (coalesce(s.cod_confirm_by,s.gateway_expires_at,s.pickup_expires_at)<=now()
        or exists(select 1 from inventory_reservations r where r.sale_id=s.id and r.status in ('active','expired') and r.expires_at<=now())
        or not exists(select 1 from inventory_reservations r where r.sale_id=s.id and r.status='active'))),
      ('capture_review',p.status='succeeded' and s.status='cancelled'),
      ('paid_unconfirmed',s.status='pending' and (s.payment_status='paid' or p.status='succeeded')),
      ('expired_pickup',s.status='cancelled' and s.pickup_storefront_id is not null and exists
        (select 1 from sale_order_events e where e.sale_id=s.id and e.event_type='cancelled' and e.note='Pickup hold expired.')),
      ('failed_reversal',exists(select 1 from sale_refunds f join sale_refund_allocations a on a.refund_id=f.id
        where f.sale_id=s.id and (a.status='needs_review' or (a.status in ('submitted','submitting','pending') and a.updated_at<now()-interval '1 day')))),
      ('totals_mismatch',s.status='completed' and not exists(select 1 from sale_refunds f where f.sale_id=s.id)
        and (abs(s.final_total-coalesce(s.due_amount,0)-coalesce((select sum(amount) from sale_payments where sale_id=s.id),0))>0.005
        or abs(s.final_total-coalesce(s.delivery_fee,0)+coalesce((select sum(cr.discount_amount) from coupon_redemptions cr where cr.sale_id=s.id and cr.business_id=s.business_id),0)-coalesce((select sum(line_total) from sale_items where sale_id=s.id),0))>0.005))
    ) problem(kind,open)
    where s.business_id=${businessId} and (s.origin_storefront_id is not null or
      (problem.kind='capture_review' and s.channel='custom_storefront' and s.integration_id is not null))
    and ${storeId?sql`s.origin_storefront_id=${storeId}`:sql`true`} and ${accessible?sql`s.location_id in (${sql.join(
      accessible.map((i) => sql`${i}`),
      sql`,`,
    )})`:sql`true`}
    and problem.open and ${id ? sql`s.id=${id}` : sql`true`}
    and not exists(select 1 from sale_order_events e where e.sale_id=s.id and e.event_type='ops_resolved' and e.metadata->>'kind'=problem.kind)
    ${storeId?sql``:sql`order by s.cod_confirm_by nulls last,s.id limit 250`}`;
}
export async function exceptions(req: Request, res: Response) {
  try {
    const { businessId, accessible } = await scope(req);
    const rows = accessible.length ? (await db.execute(queue(businessId, accessible))).rows : [];
    res.json({ success: true, data: rows });
  } catch (e) {
    sendSafeError(res, e, "Unable to load order exceptions.");
  }
}
export async function handleException(req: Request, res: Response) {
  try {
    const { businessId, accessible } = await scope(req);
    const input = z
      .object({
        kind: z.string().max(32),
        action: z.enum(["escalate", "acknowledge", "refund_verified"]),
        note: z.string().trim().min(5).max(450),
      })
      .safeParse(req.body);
    const id = Number(req.params.orderId);
    if (!input.success || !Number.isSafeInteger(id) || id <= 0)
      throw new BadRequestError("Provide an order and a detailed reference.");
    const { kind, action, note } = input.data;
    if (
      action !== "escalate" &&
      !(kind === "expired_pickup" && action === "acknowledge") &&
      !(kind === "capture_review" && action === "refund_verified")
    )
      throw new BadRequestError("Correct this discrepancy in its source workflow.");
    await db.transaction(async (tx) => {
      const [order] = await tx
        .select({ id: sales.id, assigned: sales.assignedToUserId })
        .from(sales)
        .where(
          and(eq(sales.businessId, businessId), eq(sales.id, id), inArray(sales.locationId, accessible)),
        )
        .for("update");
      if (!order) throw new NotFoundError("Order unavailable.");
      const issue = (await tx.execute(queue(businessId, accessible, id))).rows.find(
        (row) => row.kind === kind,
      );
      if (!issue || (action === "escalate" && issue.escalation === note))
        throw new ConflictError("Refresh this order. This action was already handled.");
      const escalated = action === "escalate";
      await recordOrderEventInTx(tx, {
        businessId,
        saleId: id,
        eventType: escalated ? "ops_escalated" : "ops_resolved",
        actorUserId: req.user!.id,
        note,
        metadata: { kind, action, amount: issue.total, reference: issue.reference },
      });
      if (escalated)
        await notifyInTx(tx, {
          businessId,
          kind: "system",
          severity: "critical",
          title: "Online order needs review",
          body: "Review order " + issue.invoice + " in Online Orders.",
          payload: { saleId: id },
        });
    });
    res.json({ success: true });
  } catch (e) {
    sendSafeError(res, e, "Unable to record the review.");
  }
}

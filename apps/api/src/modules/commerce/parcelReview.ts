import type { Request, Response } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";

const amount = z
  .number()
  .min(0)
  .max(999999999)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 0.00001);
const field = z.string().trim().min(1).max(100);
const statements = z
  .array(
    z.object({
      provider: field,
      reference: field,
      invoice: field,
      collected: amount,
      charges: amount,
      returned: amount,
      paid: amount,
      evidence: z.string().trim().min(3).max(500),
    }),
  )
  .min(1)
  .max(500);
// Evidence only. The existing payout, reversal and sale payment workflows own ledger postings.
export async function statementReview(req: Request, res: Response) {
  try {
    const b = getBusinessId(req);
    const rows = req.method === "POST" ? statements.safeParse(req.body?.rows) : null;
    if (rows && !rows.success)
      throw new BadRequestError(
        "Provide 1–500 parcel rows with invoice, provider, statement reference, evidence and amounts to two decimals.",
      );
    const results = await db.transaction(async (tx) => {
      const outcomes = [];
      if (rows) {
        await tx.execute(sql`select pg_advisory_xact_lock(619,${b})`);
        for (const r of rows.data) {
          const provider = r.provider.toLowerCase();
          const found = await tx.execute(
            sql`select * from storefront_statements where business_id=${b} and provider=${provider} and reference=${r.reference} and invoice=${r.invoice}`,
          );
          const previous = found.rows[0];
          if (previous) {
            const identical =
              (["collected", "charges", "returned", "paid"] as const).every(
                (k) => Number(previous[k]) === r[k],
              ) && previous.evidence === r.evidence;
            if (!identical)
              throw new ConflictError(
                "Statement reference already used with different values for " +
                  r.invoice +
                  ". No rows imported.",
              );
            outcomes.push({ invoice: r.invoice, state: "duplicate" });
            continue;
          }
          const sale = (
            await tx.execute(
              sql`select s.id,s.final_total,s.fulfillment_status,s.status,sh.courier_name,sh.courier_provider,s.gateway_expires_at,(select coalesce(sum(amount),0) from sale_payments p where p.sale_id=s.id and p.business_id=s.business_id) as collected from sales s left join sale_shipments sh on sh.sale_id=s.id and sh.business_id=s.business_id where s.business_id=${b} and s.invoice_number=${r.invoice} and s.origin_storefront_id is not null and s.pickup_storefront_id is null`,
            )
          ).rows[0];
          const other = await tx.execute(
            sql`select id from storefront_statements where business_id=${b} and invoice=${r.invoice} and state='matched'`,
          );
          const state = !sale
            ? "unmatched"
            : other.rows.length
              ? "duplicate"
              : Number(sale.final_total) !== r.collected ||
                  sale.fulfillment_status !== "delivered" ||
                  sale.status !== "completed" || sale.courier_provider != null || sale.gateway_expires_at != null || Number(sale.collected)!==r.collected ||
                  String(sale.courier_name ?? "")
                    .trim()
                    .toLowerCase() !== provider ||
                  Math.round((r.charges + r.paid + r.returned - r.collected) * 100) > 0
                ? "disputed"
                : "matched";
          await tx.execute(
            sql`insert into storefront_statements(business_id,provider,reference,invoice,sale_id,collected,charges,returned,paid,evidence,state,actor_id) values(${b},${provider},${r.reference},${r.invoice},${sale?.id ?? null},${r.collected},${r.charges},${r.returned},${r.paid},${r.evidence},${state},${req.user!.id})`,
          );
          outcomes.push({ invoice: r.invoice, state });
        }
      }
      const parcels = (
        await tx.execute(sql`select t.provider,t.reference,t.invoice,t.state,t.evidence,t.collected,t.charges,t.returned,t.paid,t.actor_id,
 s.final_total as sale_total,s.due_amount as customer_due,
 (select coalesce(sum(amount),0) from sale_payments p where p.sale_id=t.sale_id and p.business_id=t.business_id) customer_paid,
 (select coalesce(sum(refund_total),0) from sale_refunds f where f.sale_id=t.sale_id and f.business_id=t.business_id) refunded,
 case when t.state='matched' then t.collected-t.charges-t.returned-t.paid end outstanding
 from storefront_statements t left join sales s on s.id=t.sale_id and s.business_id=t.business_id where t.business_id=${b} order by t.id desc`)
      ).rows;
      const totals = (
        await tx.execute(
          sql`select provider,reference,sum(collected) collected,sum(charges) charges,sum(returned) returned,sum(paid) paid,sum(collected-charges-returned-paid) outstanding from storefront_statements where business_id=${b} and state='matched' group by provider,reference order by provider,reference`,
        )
      ).rows;
      return { outcomes, parcels, totals };
    });
    res.json({ success: true, data: results });
  } catch (e) {
    sendSafeError(res, e, "Unable to reconcile these statements.");
  }
}

const action = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rider_assigned"), note: field }),
  z.object({ kind: z.literal("collection_proof"), note: z.string().trim().min(3).max(400) }),
  z.object({ kind: z.literal("reattempt"), note: field }),
  z.object({
    kind: z.literal("parcel_inspected"),
    note: field,
    fee: amount,
    lines: z
      .array(
        z.object({
          id: z.number().int().positive(),
          received: z.number().int().nonnegative(),
          damaged: z.number().int().nonnegative(),
        }),
      )
      .min(1),
  }),
]);
export async function parcelAction(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req),
      saleId = Number(req.params.orderId),
      actorUserId = req.user!.id;
    const accessible = await listAccessibleLocationIds(
      businessId,
      actorUserId,
      callerHasPermission(req, "*"),
    );
    const parsed = action.safeParse(req.body);
    if (!parsed.success || !Number.isSafeInteger(saleId))
      throw new BadRequestError("Check the parcel details and evidence.");
    const a = parsed.data;
    await db.transaction(async (tx) => {
      const row = (
        await tx.execute(
          sql`select s.location_id,s.fulfillment_status,s.status,sh.courier_provider,sh.status as shipment from sales s left join sale_shipments sh on sh.business_id=s.business_id and sh.sale_id=s.id where s.id=${saleId} and s.business_id=${businessId} and s.origin_storefront_id is not null and s.pickup_storefront_id is null for update of s`,
        )
      ).rows[0];
      if (!row || !accessible.includes(Number(row.location_id)))
        throw new NotFoundError("Shipment not found.");
      if (row.status !== "completed") throw new ConflictError("Confirm the order first.");
      if (a.kind === "reattempt") {
        if (row.courier_provider || row.shipment !== "failed" || row.fulfillment_status !== "shipped")
          throw new ConflictError("Only failed manual shipments can be retried here.");
        await tx.execute(
          sql`update sale_shipments set status='in_transit',updated_at=now() where sale_id=${saleId} and business_id=${businessId}`,
        );
      } else if (a.kind === "parcel_inspected") {
        if (!["failed", "delivered"].includes(String(row.shipment)))
          throw new ConflictError("Wait for a delivery result before recording physical receipt.");
        const items = (
          await tx.execute(
            sql`select id,quantity from sale_items where sale_id=${saleId} and business_id=${businessId}`,
          )
        ).rows;
        if (
          items.length !== a.lines.length ||
          !items.every((i) =>
            a.lines.some(
              (l) => l.id === i.id && l.received <= Number(i.quantity) && l.damaged <= l.received,
            ),
          )
        )
          throw new BadRequestError("Check received and damaged counts for every ordered line.");
      } else if (
        a.kind === "collection_proof" &&
        !["shipped", "delivered"].includes(String(row.fulfillment_status))
      )
        throw new ConflictError("Record shipment before adding collection proof.");
      else if (a.kind === "rider_assigned" && row.fulfillment_status === "delivered")
        throw new ConflictError("Already delivered.");
      await recordOrderEventInTx(tx, {
        businessId,
        saleId,
        eventType: a.kind,
        actorUserId,
        note: a.note,
        metadata: a,
      });
    });
    res.json({ success: true });
  } catch (e) {
    sendSafeError(res, e, "Unable to update the parcel.");
  }
}
export async function serviceHistory(req: Request, res: Response) {
  try {
    const b = getBusinessId(req),
      saleId = Number(req.params.orderId);
    if (!Number.isSafeInteger(saleId)) throw new BadRequestError("Choose an order.");
    const accessible = await listAccessibleLocationIds(b, req.user!.id, callerHasPermission(req, "*"));
    const result = await db.execute(sql`select n.kind,n.channel,n.locale,n.created_at,
 coalesce(m.status::text,n.outcome,'waiting') status,coalesce(m.retry_count,n.attempts) retries
 from storefront_notices n join sales s on s.id=n.sale_id and s.business_id=n.business_id
 left join comm_messages m on m.entity_type='storefront_notice' and m.entity_id=n.id and m.business_id=n.business_id
 where n.business_id=${b} and n.sale_id=${saleId} and s.location_id in (${
   accessible.length
     ? sql.join(
         accessible.map((id) => sql`${id}`),
         sql`,`,
       )
     : sql`null`
 }) order by n.id desc`);
    res.json({ success: true, data: result.rows });
  } catch (e) {
    sendSafeError(res, e, "Unable to read service messages.");
  }
}

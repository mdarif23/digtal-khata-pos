import { roundMoney } from "../../utils/roundMoney.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { getProfitabilitySummary } from "../reports/onlineProfitability.service.js";
import type { Request, Response } from "express";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { storefrontAnalyticsEvents } from "../../db/schema/storefrontAnalyticsEvents.js";
import { storefronts } from "../../db/schema/storefronts.js";
import { getBusinessId } from "../../middleware/business.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { requireStorefront } from "./storefronts.service.js";

/**
 * Storefront analytics (stage 6). Tracked metrics come from the beacon
 * table; orders/revenue come from the unified sales table (channel
 * custom_storefront). Everything below is MEASURED — no estimated numbers
 * are presented as tracked.
 */

const beaconSchema = z.object({
  storefrontId: z.number().int().positive(),
  eventType: z.enum(["visit", "product_view", "add_to_cart", "checkout_start"]),
  path: z.string().trim().max(300).optional(),
  productId: z.number().int().positive().optional(),
  visitorRef: z.string().uuid().optional(),
  eventId: z.string().uuid().optional(),
});

/** Beacon sink for the renderer bridge. Fails closed on unknown stores. */
export async function recordAnalyticsEvent(req: Request, res: Response) {
  try {
    const parsed = beaconSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new BadRequestError(
        parsed.error.issues[0]?.message ?? "Invalid analytics event.",
      );
    }
    const input = parsed.data;
    const [storefront] = await db
      .select({
        id: storefronts.id,
        status: storefronts.status,
        analyticsEnabled: storefronts.analyticsEnabled,
      })
      .from(storefronts)
      .where(eq(storefronts.id, input.storefrontId))
      .limit(1);
    if (!storefront || storefront.status !== "published") {
      // Silent accept (no error to probe storefront existence with) — but
      // nothing is recorded for non-published stores.
      return res.status(200).json({ success: true });
    }
    if (!storefront.analyticsEnabled) {
      return res.status(200).json({ success: true });
    }
    await db.insert(storefrontAnalyticsEvents).values({
      storefrontId: storefront.id,
      eventType: input.eventType,
      eventId: input.eventId ?? null,
      productId: input.productId ?? null,
      visitorRef: input.visitorRef ?? null,
    }).onConflictDoNothing();
    res.status(200).json({ success: true });
  } catch (err) {
    console.error("Analytics beacon failed:", err);
    // Beacons are fire-and-forget: never surface errors to shoppers.
    res.status(200).json({ success: true });
  }
}

/** Report in local calendar days, including the current business day. */
export async function getStorefrontAnalytics(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const storefrontId = Number(req.params.storefrontId);
    if (!Number.isInteger(storefrontId) || storefrontId <= 0) throw new BadRequestError("Invalid storefront.");
    const store = await requireStorefront(businessId, storefrontId);
    const days = Math.min(90, Math.max(1, Math.floor(Number(req.query.days) || 30)));
    const timezone = await getBusinessTimezone(db, businessId);
    const offset = req.query.period === "previous" ? days : 0;
    const today = sql`((now() at time zone ${timezone})::date - ${offset}::int)`;
    const [range] = (await db.execute<{start:string; end:string}>(sql`
      select (${today} - ${days - 1}::int)::text as start, ${today}::text as end`)).rows;
    if (!range) throw new Error("Missing reporting window");
    const from = sql`(${range.start}::date::timestamp at time zone ${timezone})`;
    const until = sql`((${range.end}::date + 1)::timestamp at time zone ${timezone})`;
    const scope = sql`s.business_id=${businessId} and s.channel='custom_storefront'
      and s.origin_storefront_id=${storefrontId}`;
    const orderWindow = sql`${scope} and s.created_at >= ${from} and s.created_at < ${until}
      and s.status in ('pending','completed','refunded')`;

    // Reuse finance's VAT, charge, coupon and dated refund rules. Only return sales figures.
    const finance = await getProfitabilitySummary(businessId, { storefrontId, from:range.start, to:range.end });
    const [totals] = (await db.execute(sql`
      with events as (
        select event_type, visitor_ref from storefront_analytics_events
        where storefront_id=${storefrontId} and occurred_at >= ${from} and occurred_at < ${until}
      ), sessions as (
        select distinct visitor_ref from events where event_type='visit' and visitor_ref is not null
      ), purchases as (
        select s.*, v.visitor_ref as matched from sales s
        left join sessions v on v.visitor_ref=s.storefront_session::text
        where ${orderWindow}
      )
      select count(*)::int orders, coalesce(sum(final_total),0)::float placed,
        count(*) filter(where status='pending')::int pending,
        coalesce(sum(final_total) filter(where status='pending'),0)::float pending_value,
        coalesce(sum(final_total) filter(where status in ('completed','refunded')),0)::float confirmed,
        coalesce(sum(due_amount) filter(where status='completed'),0)::float outstanding,
        coalesce(sum(due_amount) filter(where status='completed' and fulfillment_status='delivered'),0)::float delivered_due,
        count(matched)::int tracked_orders, count(distinct matched)::int converted,
        count(distinct matched) filter(where payment_status='paid')::int paid,
        -- A later return changes current fulfillment. Count a handoff only when it actually happened.
        count(distinct matched) filter(where fulfillment_status in ('delivered','picked_up')
          or (fulfillment_status in ('return_requested','partially_returned','returned') and exists (
            select 1 from sale_order_events handoff
            where handoff.sale_id=purchases.id and handoff.business_id=purchases.business_id
              and handoff.event_type in ('delivered','picked_up')
          )))::int delivered,
        (select count(*)::int from sessions) sessions,
        (select count(*)::int from events where event_type='visit') visits,
        (select count(*)::int from events where event_type='product_view') views,
        (select count(*)::int from events where event_type='add_to_cart') adds,
        (select count(*)::int from events where event_type='checkout_start') starts,
        (select coalesce(sum(p.amount),0)::float from sale_payments p
          join sales s on s.id=p.sale_id and s.business_id=p.business_id
          where ${scope} and p.amount>0 and p.payment_method <> 'delivery_fee_refund'
          and p.payment_date >= (${from} at time zone 'UTC') and p.payment_date < (${until} at time zone 'UTC')) collected
      from purchases`)).rows;
    if (!totals) throw new Error("Missing store totals");

    // Rank items from the placed cohort, net of returns through the reporting cut-off.
    const bestSellers = (await db.execute(sql`
      select p.id as "productId", p.name, round(sum(i.quantity-coalesce(ret.qty,0))::numeric, 4)::float quantity
      from sales s join sale_items i on i.sale_id=s.id and i.business_id=s.business_id
      join product_variants v on v.id=i.variant_id join products p on p.id=v.product_id
      left join lateral (
        select sum(ri.quantity) qty from sale_refund_items ri
        join sale_refunds r on r.id=ri.refund_id and r.sale_id=s.id
        where ri.sale_item_id=i.id and ri.business_id=s.business_id and r.created_at < ${until}
      ) ret on true
      where ${orderWindow} and s.status in ('completed','refunded')
      group by p.id,p.name having sum(i.quantity-coalesce(ret.qty,0))>0
      order by quantity desc,p.id limit 5`)).rows;

    const campaigns=(await db.execute(sql`
      select coalesce(a.campaign,'Unattributed') campaign,coalesce(a.source,'storefront') source,
       count(*)::int orders,count(*) filter(where s.status='cancelled')::int cancellations,
       count(*) filter(where s.status='completed' and s.payment_status='paid' and a.referral_id is not null)::int referrals,
       count(distinct s.shopper_id) filter(where s.status='completed' and exists(select 1 from sales prev
       where prev.shopper_id=s.shopper_id and prev.origin_storefront_id=s.origin_storefront_id
       and prev.id<s.id and prev.status='completed' and prev.payment_status='paid'))::int repeat_buyers,
       coalesce(sum(s.final_total) filter(where s.status in ('completed','refunded')),0)::float confirmed,
       coalesce(sum((select sum(r.refund_total) from sale_refunds r where r.sale_id=s.id and r.business_id=s.business_id and r.created_at<${until})),0)::float refunds,
       coalesce(sum((select sum(p.amount) from sale_payments p where p.sale_id=s.id and p.business_id=s.business_id and p.amount>0 and p.payment_method <> 'delivery_fee_refund'
        and p.payment_date < (${until} at time zone 'UTC'))),0)::float collected
      from sales s left join storefront_attribution a on a.sale_id=s.id and a.storefront_id=s.origin_storefront_id
      where ${scope} and s.created_at>=${from} and s.created_at<${until}
      group by 1,2 order by 3 desc`)).rows;
    const sessions = Number(totals.sessions);
    const rate = (n:unknown) => store.analyticsEnabled && sessions
      ? Number((Number(n) * 100 / sessions).toFixed(2)) : null;
    res.status(200).json({ success:true, data: {
      days, timezone, from: range.start, to: range.end,
      campaigns,tracked: { visits:totals.visits, sessions, productViews:totals.views, addToCarts:totals.adds,
        checkoutStarts:totals.starts, orders:totals.tracked_orders, convertedSessions:totals.converted },
      orders:totals.orders, placedValue:totals.placed, pendingOrders:totals.pending,
      pendingValue:totals.pending_value, confirmedValue:totals.confirmed, outstanding:totals.outstanding,
      deliveredDue:totals.delivered_due, collected:totals.collected, revenue:finance.netProductSales, discounts:finance.discounts,
      grossMerchandise:finance.grossProductSales, shipping:finance.shippingIncome,
      netSalesIncludingShipping: roundMoney(finance.netProductSales + finance.shippingIncome),
      refunds:finance.productRefunds, confirmedOrders:finance.completedOrders,
      conversionRate: rate(totals.converted), paidConversionRate:rate(totals.paid),
      deliveredConversionRate:rate(totals.delivered), bestSellers,
      notes: [
        "Orders use the local placement date and exclude cancellations. Confirmed orders include refunded sales.",
        "Net sales include shipping and exclude VAT. Shipping is shown gross. Refunds and collections use their own transaction dates.",
        "Conversion counts distinct sessions with a visit and a non-cancelled order in this period. Tracking gaps reduce coverage."
      ],
    }});
  } catch (err) {
    sendSafeError(res, err, "Unable to load analytics right now.");
  }
}

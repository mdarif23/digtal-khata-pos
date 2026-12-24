import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import type { Tx } from "../../services/audit.js";
import { evaluateCouponInTx, recordCouponRedemptionInTx } from "../../services/coupons.js";
import { BadRequestError } from "../../utils/handleError.js";

export const growthSchema = z.object({
  couponIds: z.array(z.number().int().positive()).max(100).default([]),
  shipping: z.boolean().default(false),
  stackShipping: z.boolean().default(false),
  segment: z.enum(["all", "returning", "group", "loyal"]).default("all"),
  groupId: z.number().int().positive().nullable().default(null),
  points: z.number().int().positive().default(1),
  recovery: z.boolean().default(false),
  alerts: z.boolean().default(false),
  reviews: z.boolean().default(false),
  feed: z.boolean().default(false),
  social: z.boolean().default(false),
  referrals: z.boolean().default(false),
  support: z
    .string()
    .regex(/^(?:https:\/\/(?:wa\.me\/\d{8,16}|m\.me\/[\w.]+))?$/)
    .default(""),
  campaigns: z
    .array(z.string().regex(/^[a-z][a-z0-9_-]{0,49}$/))
    .max(50)
    .default([]),
  ga: z.boolean().default(false),
  pixel: z.boolean().default(false),
  capi: z.boolean().default(false),
  test: z.boolean().default(true),
});
export async function growth(id: number, reader: Pick<typeof db, "execute"> = db) {
  const [row] = (
    await reader.execute(sql`select settings from storefront_growth where storefront_id=${id}`)
  ).rows;
  return growthSchema.parse(row?.settings ?? {});
}
export type GrowthInput = {
  coupon?: string | undefined;
  campaign?: string | undefined;
  source?: string | undefined;
  referral?: string | undefined;
  consent?: boolean | undefined;
};
export async function quoteGrowth(
  tx: Tx,
  store: number,
  businessId: number,
  shopper: number | null,
  customerId: number | null,
  input: GrowthInput,
  subtotal: number,
  fee: number,
) {
  const cfg = await growth(store, tx);
  const code = input.coupon?.trim();
  let eligible = cfg.segment === "all";
  if (shopper && customerId && !eligible) {
    const [row] = (
      await tx.execute(sql`select customer_group_id,
 (select coalesce(sum(points),0) from loyalty_ledger where customer_id=c.id and business_id=c.business_id) points,
 exists(select 1 from sales where origin_storefront_id=${store} and shopper_id=${shopper} and status='completed' and payment_status='paid') returning_customer
 from customers c where c.business_id=${businessId} and c.id=${customerId}`)
    ).rows;
    eligible =
      !!row &&
      (cfg.segment === "returning"
        ? !!row.returning_customer
        : cfg.segment === "group"
          ? !!cfg.groupId && row.customer_group_id === cfg.groupId
          : Number(row.points) >= cfg.points);
  }
  let coupon;
  if (code) {
    const [allowed] = (
      await tx.execute(
        sql`select id,per_customer_limit from coupons where business_id=${businessId} and upper(code)=upper(${code})`,
      )
    ).rows;
    if (!eligible || !allowed || !cfg.couponIds.includes(Number(allowed.id)))
      throw new BadRequestError("Coupon not available for this checkout.");
    if (!customerId && Number(allowed.per_customer_limit) > 0)
      throw new BadRequestError("Sign in to redeem this coupon.");
    coupon = await evaluateCouponInTx(tx, {
      businessId,
      customerId,
      code,
      afterDiscountTotal: subtotal,
      forRedemption: true,
    });
    if (!cfg.couponIds.includes(coupon.couponId)) throw new BadRequestError("Invalid offer.");
  }
  const shippingSaved = eligible && cfg.shipping && (!coupon || cfg.stackShipping) ? fee : 0;
  const campaign = input.campaign && cfg.campaigns.includes(input.campaign) ? input.campaign : null;
  const source =
    cfg.social && ["whatsapp", "messenger"].includes(input.source ?? "") ? input.source! : "storefront";
  let referralId: number | null = null;
  if (cfg.referrals && shopper && input.referral) {
    const [row] = (
      await tx.execute(sql`select m.shopper_id from storefront_members m where m.storefront_id=${store} and m.referral=${input.referral} and m.shopper_id<>${shopper}
 and exists(select 1 from sales where origin_storefront_id=m.storefront_id and shopper_id=m.shopper_id and status='completed' and payment_status='paid')
 and not exists(select 1 from sales where origin_storefront_id=m.storefront_id and shopper_id=${shopper} and status in ('pending','completed','refunded'))`)
    ).rows;
    if (row) referralId = Number(row.shopper_id);
  }
  return { coupon, shippingSaved, campaign, source, referralId, consent: input.consent === true };
}
export async function saveGrowth(
  tx: Tx,
  g: Awaited<ReturnType<typeof quoteGrowth>>,
  store: number,
  businessId: number,
  saleId: number,
  shopper: number | null,
  customerId: number | null,
) {
  if (g.coupon)
    await recordCouponRedemptionInTx(tx, {
      businessId,
      saleId,
      customerId,
      couponId: g.coupon.couponId,
      discountAmount: g.coupon.discountAmount,
    });
  await tx.execute(sql`insert into storefront_attribution(sale_id,storefront_id,source,campaign,referral_id,coupon_id,shipping_saved,ads_consent)
 values(${saleId},${store},${g.source},${g.campaign},${g.referralId},${g.coupon?.couponId ?? null},${g.shippingSaved},${g.consent})`);
  if (shopper)
    await tx.execute(
      sql`update storefront_members set checkout_at=null where shopper_id=${shopper} and storefront_id=${store}`,
    );
}

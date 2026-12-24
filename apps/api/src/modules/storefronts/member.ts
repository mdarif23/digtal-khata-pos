import { offers, purchasePaths } from "./sellability.js";
import type { Request, Response } from "express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { getBusinessId } from "../../middleware/business.js";
import { resolveShopper } from "./shoppers.service.js";
import { requireStorefront } from "./storefronts.service.js";
import { growth, growthSchema } from "./growth.js";
import { scheduled } from "./sellability.js";

const id = z.number().int().positive();
const short = z.string().trim().max(100);
const address = z.object({
  address: z.string().trim().min(4).max(500),
  city: short.min(1),
  division: short,
  thana: short,
  area: short,
  landmark: z.string().trim().max(150),
});
const input = z.object({
  storefrontId: id,
  token: z.string().max(200).optional(),
  action: z.enum([
    "public",
    "profile",
    "addresses",
    "wish",
    "alert",
    "review",
    "return",
    "recovery",
    "checkout",
    "reorder",
  ]),
  addresses: z.array(address).max(5).optional(),
  enabled: z.boolean().optional(),
  subject: id.optional(),
  rating: z.number().int().min(1).max(5).optional(),
  body: z.string().trim().min(3).max(600).optional(),
});
export async function member(req: Request, res: Response) {
  try {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Check your request.");
    const v = parsed.data,
      s = v.storefrontId;
    const [store] = (
      await db.execute(
        sql`select s.business_id,s.shopper_accounts_enabled from storefronts s join businesses b on b.id=s.business_id where s.id=${s} and s.status='published' and b.status='active' and b.mode<>'physical_only'`,
      )
    ).rows;
    if (!store) throw new NotFoundError("Store unavailable.");
    const cfg = await growth(s);
    const product = v.subject ?? 0;
    const productAction = ["public", "wish", "alert", "review"].includes(v.action);
    if (
      productAction &&
      !(
        await db.execute(
          sql`select 1 from storefront_product_visibility join products p on p.id=product_id where storefront_id=${s} and product_id=${product} and p.business_id=${store.business_id} and p.status='active' and published and ${scheduled()}`,
        )
      ).rows.length
    )
      throw new NotFoundError("Product unavailable.");
    if (v.action === "public") {
      const reviews = cfg.reviews
        ? (
            await db.execute(
              sql`select rating,body from storefront_requests where storefront_id=${s} and kind='review' and subject_id=${product} and status='approved' order by id desc limit 30`,
            )
          ).rows
        : [];
      return res.json({ success: true, data: { reviews } });
    }
    const who = store.shopper_accounts_enabled === true && (await resolveShopper(s, v.token ?? ""));
    if (!who) throw new BadRequestError("Sign in to this store to continue.");
    const u = who.id;
    await db.execute(
      sql`insert into storefront_members(shopper_id,storefront_id) values(${u},${s}) on conflict do nothing`,
    );
    const scope = sql`shopper_id=${u} and storefront_id=${s}`;
    if (v.action === "addresses" && v.addresses)
      await db.execute(
        sql`update storefront_members set address_book=${JSON.stringify(v.addresses)}::jsonb where ${scope}`,
      );
    if (v.action === "wish" || v.action === "alert") {
      if (v.action === "alert" && !cfg.alerts && v.enabled)
        throw new BadRequestError("Alerts unavailable.");
      if (v.action === "alert" && v.enabled) {
        const options = await offers(await purchasePaths(s), { productIds: [product] });
        if ([...options.values()].some((o) => !o.reason))
          throw new BadRequestError("Already available.");
      }
      const col = v.action === "wish" ? sql`wishlist` : sql`alerts`;
      await db.execute(
        sql`update storefront_members set ${col}=case when ${!!v.enabled} then (array_prepend(${product}::int,array_remove(${col},${product}::int)))[1:100] else array_remove(${col},${product}::int) end where ${scope}`,
      );
    }
    if (v.action === "recovery")
      await db.execute(
        sql`update storefront_members set recovery=${!!v.enabled},checkout_at=null where ${scope}`,
      );
    if (v.action === "checkout" && cfg.recovery)
      await db.execute(sql`update storefront_members set checkout_at=now() where ${scope} and recovery`);
    const own = sql`s.origin_storefront_id=${s} and s.shopper_id=${u} and s.business_id=${store.business_id}`;
    if (v.action === "return" || v.action === "review") {
      const review = v.action === "review";
      if (!v.body || (review && (!v.rating || !cfg.reviews)))
        throw new BadRequestError("Enter the required details.");
      const [purchase] = (
        await db.execute(
          sql`select s.id from sales s join sale_items i on i.sale_id=s.id join product_variants a on a.id=i.variant_id where ${own} and s.status='completed' and s.fulfillment_status in ('delivered','picked_up') and ${review ? sql`a.product_id=${product}` : sql`s.id=${product}`} limit 1`,
        )
      ).rows;
      if (!purchase) throw new BadRequestError("A delivered order from this account is required.");
      const saved = await db.execute(
        sql`insert into storefront_requests(storefront_id,shopper_id,kind,subject_id,rating,body) values(${s},${u},${v.action},${product},${review ? v.rating! : null},${v.body}) on conflict do nothing returning id`,
      );
      if (!saved.rows.length) throw new BadRequestError("Already submitted.");
    }
    if (v.action === "reorder") {
      const lines = (
        await db.execute(
          sql`select i.variant_id "variantId",sum(i.quantity)::int quantity,a.product_id "productId",p.name from sales s join sale_items i on i.sale_id=s.id join product_variants a on a.id=i.variant_id join products p on p.id=a.product_id where ${own} and s.id=${product} group by i.variant_id,a.product_id,p.name`,
        )
      ).rows;
      if (!lines.length) throw new NotFoundError("Order unavailable.");
      return res.json({ success: true, data: { lines } });
    }
    const [profile] = (
      await db.execute(sql`select m.address_book addresses,m.wishlist,m.alerts,m.recovery,
 case when ${cfg.referrals} and exists(select 1 from sales s where ${own} and s.status='completed' and s.payment_status='paid') then m.referral end referral,
 (select coalesce(sum(points),0)::float from loyalty_ledger where business_id=${store.business_id} and customer_id=c.id) points,
 coalesce(c.marketing_opt_in,false) marketing
 from storefront_members m left join crm_shopper_links l on l.shopper_id=m.shopper_id and l.business_id=${store.business_id} left join customers c on c.id=l.customer_id and c.business_id=l.business_id where m.shopper_id=${u} and m.storefront_id=${s}`)
    ).rows;
    const requests = (
      await db.execute(
        sql`select kind,subject_id,status from storefront_requests where ${scope} order by id desc limit 50`,
      )
    ).rows;
    return res.json({ success: true, data: { ...profile, requests } });
  } catch (e) {
    sendSafeError(res, e, "Unable to update your account.");
  }
}

export async function manageGrowth(req: Request, res: Response) {
  try {
    const s = Number(req.params.storefrontId),
      b = getBusinessId(req);
    await requireStorefront(b, s);
    if (req.method === "PUT") {
      const config = growthSchema.safeParse(req.body);
      if (!config.success) throw new BadRequestError("Check support links, segments and campaign tags.");
      const settings = config.data;
      const allowed = (await db.execute(sql`select id from coupons where business_id=${b}`)).rows.map(
        (r) => r.id,
      );
      if (settings.couponIds.some((i) => !allowed.includes(i)))
        throw new BadRequestError("Choose coupons from this business.");
      if (
        settings.segment === "group" &&
        !(
          await db.execute(
            sql`select id from customer_groups where business_id=${b} and id=${settings.groupId} and is_active`,
          )
        ).rows.length
      )
        throw new BadRequestError("Choose an active group.");
      await db.execute(sql`insert into storefront_growth(storefront_id,settings) values(${s},${JSON.stringify(settings)}::jsonb) on conflict(storefront_id) do update set settings=excluded.settings,updated_at=case when
 (storefront_growth.settings->'ga',storefront_growth.settings->'capi',storefront_growth.settings->'test') is distinct from
 (excluded.settings->'ga',excluded.settings->'capi',excluded.settings->'test') then now() else storefront_growth.updated_at end`);
    }
    if (req.method === "POST") {
      const a = z
        .object({ id, status: z.enum(["approved", "rejected", "reviewing", "closed"]) })
        .safeParse(req.body);
      if (!a.success) throw new BadRequestError("Choose a request and status.");
      const { id: key, status } = a.data;
      const update = await db.execute(
        sql`update storefront_requests set status=${status},updated_by=${req.user!.id},updated_at=now() where storefront_id=${s} and id=${key} and (kind='return' or ${status} in ('approved','rejected')) returning id`,
      );
      if (!update.rows.length) throw new BadRequestError("Request unavailable.");
    }
    const requests = (
      await db.execute(
        sql`select r.id,r.kind,r.body,r.rating,r.status,r.subject_id,s.invoice_number from storefront_requests r left join sales s on r.kind='return' and s.id=r.subject_id and s.origin_storefront_id=r.storefront_id where r.storefront_id=${s} order by (r.status='pending') desc,r.id desc limit 100`,
      )
    ).rows;
    const coupons = (
      await db.execute(
        sql`select id,code,discount_type,value,used_count,usage_limit from coupons where business_id=${b} order by id desc limit 200`,
      )
    ).rows;
    const groups = (
      await db.execute(
        sql`select id,name from customer_groups where business_id=${b} and is_active order by name`,
      )
    ).rows;
    const events = (
      await db.execute(
        sql`select c.destination,c.status,count(*)::int n from storefront_conversions c join storefront_attribution a using(sale_id) where a.storefront_id=${s} group by c.destination,c.status`,
      )
    ).rows;
    return res.json({
      success: true,
      data: { settings: await growth(s), requests, coupons, groups, events },
    });
  } catch (e) {
    sendSafeError(res, e, "Unable to update store growth settings.");
  }
}

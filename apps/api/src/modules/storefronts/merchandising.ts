import { evaluateSalePromotions } from "../pricing/pricing.salePromotions.js";
import type { Request, Response } from "express";
import { sql, and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { products } from "../../db/schema/products.js";
import { storefrontProductVisibility as visibility } from "../../db/schema/storefrontProductVisibility.js";
import { getBusinessId } from "../../middleware/business.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { requireStorefront } from "./storefronts.service.js";
import { offers, purchasePaths } from "./sellability.js";
import { upsertVisibilitySchema } from "./storefront.validation.js";

const id = z.coerce.number().int().positive().max(2147483647);
const filter = z.object({
  search: z.string().trim().max(150).optional(),
  category: id.optional(),
  status: z.enum(["published", "hidden"]).optional(),
  availability: z.enum(["available", "unavailable"]).optional(),
  completeness: z.enum(["complete", "incomplete"]).optional(),
  page: id.default(1),
  size: id.max(100).default(25),
  mode: z.enum(["ids", "export", "page"]).default("page"),
  focus: id.optional(),
});
async function context(req: Request) {
  const businessId = getBusinessId(req),
    storefrontId = Number(req.params.storefrontId);
  if (!id.safeParse(storefrontId).success) throw new BadRequestError("Invalid store");
  await requireStorefront(businessId, storefrontId);
  return { businessId, storefrontId };
}
export async function catalog(req: Request, res: Response) {
  try {
    const { businessId, storefrontId } = await context(req);
    const query = filter.safeParse(req.query);
    if (!query.success) throw new BadRequestError("Invalid catalog filter");
    const f = query.data;
    const paths = await purchasePaths(storefrontId);
    if (req.query.promotion) {
      if (!callerHasPermission(req, "promotions.view"))
        return res.status(403).json({ success: false, message: "Promotion permission required." });
      const variant = id.safeParse(req.query.promotion);
      if (!variant.success) throw new BadRequestError("Choose a variant.");
      const option = (await offers(paths, { catalogReview: true, variantIds: [variant.data] })).get(
        variant.data,
      );
      if (!option) throw new BadRequestError("No active variant.");
      const result = await evaluateSalePromotions(
        db,
        businessId,
        [{ variantId: option.id, quantity: 1, unitPrice: option.price, discount: null }],
        {
          groupId: null,
          groupName: null,
          total: 0,
          cartAmounts: [],
          lineAdjustments: [null],
          stacksWithPromotions: true,
        },
        false,
        { locationId: paths.branch?.id ?? null, customerId: null },
      );
      return res.json({ success: true, data: result.applied });
    }
    const where = sql`p.business_id=${businessId}
 ${f.focus ? sql`and p.id=${f.focus}` : sql``}
 ${f.search ? sql`and (p.name ilike ${"%" + f.search + "%"} or exists(select 1 from product_variants x where x.product_id=p.id and x.sku ilike ${"%" + f.search + "%"}))` : sql``}
 ${f.category ? sql`and p.category_id=${f.category}` : sql``}
 ${f.status ? sql`and coalesce(v.published,false)=${f.status === "published"}` : sql``}
 ${f.completeness ? sql`and (coalesce(nullif(v.merchandising->>'description',''),p.description,'')<>'' and exists(select 1 from product_images i where i.product_id=p.id) and exists(select 1 from product_variants a where a.product_id=p.id and a.status='active' and a.selling_price>0))=${f.completeness === "complete"}` : sql``}`;
    const join = sql`from products p left join storefront_product_visibility v on v.product_id=p.id and v.storefront_id=${storefrontId}`;
    const offset = (f.page - 1) * f.size;
    const paged = !f.availability && f.mode !== "ids";
    const window = paged ? sql`limit ${f.size} offset ${offset}` : sql``;
    const matches = (
      await db.execute<{ id: number }>(sql`select p.id ${join} where ${where} order by p.id ${window}`)
    ).rows.map((r) => r.id);
    let ids = matches;
    if (f.availability) {
      ids = [];
      for (let i = 0; i < matches.length; i += 500) {
        const chunk = matches.slice(i, i + 500);
        const result = await offers(paths, { productIds: chunk, catalogReview: true });
        const eligible = new Set([...result.values()].filter((v) => !v.reason).map((v) => v.productId));
        ids.push(...chunk.filter((n) => eligible.has(n) === (f.availability === "available")));
      }
    }
    if (f.mode === "ids") return res.json({ success: true, data: ids });
    const page = paged ? ids : ids.slice(offset, offset + f.size);
    const total = paged
      ? (await db.execute<{ n: number }>(sql`select count(*)::int n ${join} where ${where}`)).rows[0]!.n
      : ids.length;
    const categories = f.mode === "export" ? [] : (
      await db.execute(
        sql`select distinct c.id,c.name from categories c join products p on p.category_id=c.id where p.business_id=${businessId} order by c.name,c.id`,
      )
    ).rows;
    if (!page.length)
      return res.json({ success: true, data: { total, categories, rows: [] } });
    const list = sql.join(
      page.map((n) => sql`${n}`),
      sql`,`,
    );
    const rows = (
      await db.execute<{
        id: number;
      }>(sql`select p.id,p.name,coalesce(v.published,false) published,coalesce(v.featured,false) featured,coalesce(v.sort_order,0) "sortOrder",v.seo_title "seoTitle",v.seo_description "seoDescription",coalesce(v.merchandising,'{}') merchandising,
 (select count(*)::int from product_images i where i.product_id=p.id) images,
 (select max(least(a.width,a.height)) from product_images i join media_assets a on a.id=i.asset_id where i.product_id=p.id) pixels
 ${join} where p.business_id=${businessId} and p.id in (${list}) order by p.id`)
    ).rows;
    if (f.mode === "export") return res.json({ success: true, data: { total, rows } });
    const locations = await listAccessibleLocationIds(
      businessId,
      req.user!.id,
      callerHasPermission(req, "*"),
    );
    const options = await offers(paths, { productIds: page, catalogReview: true });
    const variants = (
      await db.execute<{
        id: number;
        productId: number;
      }>(sql`select a.product_id "productId",a.id,a.sku,a.selling_price::float price,
 coalesce((select jsonb_agg(jsonb_build_object('name',l.name,'physical',s.quantity,'held',s.reserved_quantity) order by l.id) from inventory_stock s join locations l on l.id=s.location_id
 where s.variant_id=a.id and s.business_id=${businessId} and l.id in (${
   locations.length
     ? sql.join(
         locations.map((n) => sql`${n}`),
         sql`,`,
       )
     : sql`null`
 })),'[]') branches
 from product_variants a where a.business_id=${businessId} and a.product_id in (${list}) order by a.id`)
    ).rows;
    const groups = Map.groupBy(variants, (v) => v.productId);
    return res.json({
      success: true,
      data: {
        total,
        categories,
        rows: rows.map((r) => ({
          ...r,
          variants: groups.get(r.id)?.map((v) => ({ ...v, offer: options.get(v.id) })) ?? [],
        })),
      },
    });
  } catch (e) {
    sendSafeError(res, e, "Cannot load the store catalog.");
  }
}

export async function bulkCatalog(req: Request, res: Response) {
  try {
    const ctx = await context(req);
    const parsed = z
      .array(z.object({ id, patch: z.unknown() }))
      .min(1)
      .max(100)
      .safeParse(req.body?.items);
    if (!parsed.success || new Set(parsed.data.map((r) => r.id)).size !== parsed.data.length)
      throw new BadRequestError("Send 1–100 distinct products.");
    const items = parsed.data;
    const valid = new Set(
      (
        await db
          .select({ id: products.id })
          .from(products)
          .where(
            and(
              eq(products.businessId, ctx.businessId),
              inArray(
                products.id,
                items.map((r) => r.id),
              ),
            ),
          )
      ).map((r) => r.id),
    );
    const publishIds = items
      .filter((r) => valid.has(r.id) && (r.patch as { published?: boolean })?.published === true)
      .map((r) => r.id);
    const eligible = publishIds.length
      ? Map.groupBy(
          [
            ...(
              await offers(await purchasePaths(ctx.storefrontId), {
                productIds: publishIds,
                catalogReview: true,
              })
            ).values(),
          ],
          (v) => v.productId,
        )
      : new Map();
    const results: { id: number; error?: string }[] = [];
    const toggles = new Map<boolean, number[]>();
    for (const item of items) {
      const patch = upsertVisibilitySchema.safeParse(item.patch);
      const fail = (error: string) => results.push({ id: item.id, error });
      if (!valid.has(item.id)) {
        fail("Unknown product");
        continue;
      }
      if (!patch.success || !Object.keys(patch.data).length) {
        fail(patch.error?.issues[0]?.message ?? "No valid attributes");
        continue;
      }
      const options = eligible.get(item.id);
      if (patch.data.published && !options?.some((v: { supported: boolean }) => v.supported)) {
        fail(options?.[0]?.reason ?? "No eligible variant");
        continue;
      }
      const value = patch.data;
      if (Object.keys(value).length === 1 && value.published !== undefined) {
        const group = toggles.get(value.published) ?? [];
        group.push(item.id);
        toggles.set(value.published, group);
        continue;
      }
      try {
        await db
          .insert(visibility)
          .values({ ...ctx, productId: item.id, published: false, ...value })
          .onConflictDoUpdate({
            target: [visibility.storefrontId, visibility.productId],
            set: { ...value, updatedAt: new Date() },
          });
        results.push({ id: item.id });
      } catch {
        fail("Save failed. Retry this product.");
      }
    }
    for (const [published, group] of toggles) {
      try {
        await db
          .insert(visibility)
          .values(group.map((productId) => ({ ...ctx, productId, published })))
          .onConflictDoUpdate({
            target: [visibility.storefrontId, visibility.productId],
            set: { published, updatedAt: new Date() },
          });
        results.push(...group.map((id) => ({ id })));
      } catch {
        results.push(...group.map((id) => ({ id, error: "Retry this group" })));
      }
    }
    return res.json({ success: true, data: results });
  } catch (e) {
    sendSafeError(res, e, "Catalog update failed.");
  }
}

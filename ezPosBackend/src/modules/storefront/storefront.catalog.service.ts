import { readPolicy } from "../integrations/channelPolicy.js";
import { offers, purchasePaths,scheduled } from "../storefronts/sellability.js";
import { resolvePriceListLines } from "../pricing/priceLists.service.js";
import { and, asc, desc, eq, gt, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { brands } from "../../db/schema/brands.js";
import { categories } from "../../db/schema/categories.js";
import { locations } from "../../db/schema/locations.js";
import {loadGalleries,publicGallery} from "../productImages/gallery.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { integrations } from "../../db/schema/integrations.js";
import { storefrontProductVisibility } from "../../db/schema/storefrontProductVisibility.js";
import { variantOptions } from "../../db/schema/variantOptions.js";
import { variantValues } from "../../db/schema/variantValues.js";
import {
  buildVariantName,
  buildVariantOptionsLabel,
  foldVariantOptionRows,
} from "../../utils/variantDisplay.js";
import { getOnlineAvailability } from "../commerce/reservations.service.js";
import type { StorefrontContext } from "../../middleware/storefront.js";

/**
 * Storefront catalog reads (Phase 9.2). SECURITY CONTRACT: only fields
 * intended for public storefronts are selected — never purchase cost,
 * supplier data, or internal flags. Prices come from the variant table;
 * availability comes from the reservation engine (allocation-aware).
 */

export interface StorefrontVariant {
  id: number;
  gallery?:ReturnType<typeof publicGallery>;
  imageIds?:string[];
  sku: string;
  price: number;
  isDefault: boolean;
  /** Comma-joined option values, e.g. "Red, Large" — "" for option-less variants. */
  options: string;
  /** Display label "Football (Small)" — the variant the shopper is picking. */
  name: string;
  availability: number;
  unavailableReason?: string | null;
  pickupEligible?: boolean;
}

export interface StorefrontProduct {
  seoTitle?:string|null;seoDescription?:string|null;collection?:string;related?:number[];serial?:boolean;
  id: number;
  name: string;
  description: string | null;
  categoryId: number | null;
  categoryName: string | null;
  brandId: number | null;
  brandName: string | null;
  hasVariants: boolean;
  images: string[];
  mediaRevision:number;
  primaryImage?:string|null;
  gallery?:ReturnType<typeof publicGallery>;
  variants: StorefrontVariant[];
}

/** The fulfillment location for a key: its integration's, else the default. */
export async function resolveKeyLocation(
  businessId: number,
  integrationId: number | null,
): Promise<number | null> {
  if (integrationId) {
    const [integration] = await db
      .select({ locationId: integrations.locationId })
      .from(integrations)
      .where(and(eq(integrations.id, integrationId), eq(integrations.businessId, businessId)));
    if(!integration)return null;
    if(integration.locationId){
      const [source]=await db.select({id:locations.id}).from(locations).where(and(eq(locations.id,integration.locationId),eq(locations.businessId,businessId),eq(locations.status,"active")));
      return source?.id??null;
    }
  }
  const [location] = await db
    .select({ id: locations.id })
    .from(locations)
    .where(
      and(
        eq(locations.businessId, businessId),
        eq(locations.isDefault,true),eq(locations.status,"active"),
      ),
    );
  return location?.id ?? null;
}

async function loadProducts(
  ctx: StorefrontContext,
  where: ReturnType<typeof and>,
  orderBy: ReturnType<typeof asc> | ReturnType<typeof desc>,
  limit?: number,
  offset?: number,
  storefrontId?: number,
): Promise<StorefrontProduct[]> {
  // Page product IDs before expanding the variant join.
  const page = limit ? db.select({id:products.id}).from(products).where(where)
    .orderBy(orderBy,asc(products.id)).limit(limit).offset(offset??0) : undefined
  const rows = await db
    .select({
      productId: products.id,
      name: products.name,
      description: products.description,
      hasVariants: products.hasVariants,
      categoryId: products.categoryId,
      categoryName: categories.name,
      brandId: products.brandId,
      brandName: brands.name,
      variantId: productVariants.id,
      sku: productVariants.sku,
      price: productVariants.sellingPrice,
      isDefault: productVariants.isDefault,
      mediaRevision: products.mediaRevision,
    })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .leftJoin(brands, eq(brands.id, products.brandId))
    .leftJoin(
      productVariants,
      and(
        eq(productVariants.productId, products.id),
        eq(productVariants.status, "active"),
      ),
    )
    .where(page?and(where,inArray(products.id,page)):where)
    .orderBy(orderBy, asc(products.id), asc(productVariants.id));

  const productsMap = new Map<number, StorefrontProduct>();
  const variantIds: number[] = [];
  for (const row of rows) {
    let product: StorefrontProduct | undefined = productsMap.get(row.productId);
    if (!product) {
      product = {
        id: row.productId,
        name: row.name,
        description: row.description,
        categoryId: row.categoryId,
        categoryName: row.categoryName,
        brandId: row.brandId,
        brandName: row.brandName,
        hasVariants: row.hasVariants === true,
        images: [],mediaRevision:row.mediaRevision,
        variants: [],
      };
      productsMap.set(row.productId, product);
    }
    if (row.variantId && !product.variants.some((v) => v.id === row.variantId)) {
      product.variants.push({
        id: row.variantId,
        sku: row.sku ?? "",
        price: Number(row.price ?? 0),
        isDefault: row.isDefault === true,
        // Filled in with the option labels below, after the batched fetch.
        options: "",
        name: "",
        availability: 0,
      });
      variantIds.push(row.variantId);
    }

  }

  // Availability per variant, allocation-aware via the reservation engine.
  const locationId = await resolveKeyLocation(ctx.businessId, ctx.integrationId);
  const listedVariants = [...productsMap.values()].flatMap((item) => item.variants);
  const hosted = storefrontId ? await offers(await purchasePaths(storefrontId),{variantIds}) : null;
  const listedPrices = hosted || (await readPolicy(db,ctx.businessId,ctx.integrationId))?.price_mode==="base" ? [] : await resolvePriceListLines(db, {
    businessId: ctx.businessId, customerId: null, locationId, channel: "custom_storefront",
  }, listedVariants.map((variant) => ({ variantId: variant.id, quantity: 1, unitPrice: variant.price })), { catalog: true });
  listedVariants.forEach((variant, index) => {
    variant.price = listedPrices[index]?.unitPrice ?? variant.price;
  });
  const availability = !hosted && locationId
    ? await getOnlineAvailability(
        ctx.businessId,
        locationId,
        ctx.integrationId,
        variantIds,
        db,
        { websiteOnly: true },
      )
    : new Map<number, number>();

  // Option labels batched per distinct variant — the shopper must be able to
  // tell "Football (Small)" from "Football (Big)".
  const ids=new Map<number,number[]>();
  let optionsByVariant = new Map<number, string[]>();
  if (variantIds.length > 0) {
    const optRows = await db
      .select({
        variantId: variantValues.variantId,
        optionId:variantOptions.id, value: variantOptions.value,
      })
      .from(variantValues)
      .innerJoin(variantOptions, eq(variantValues.optionId, variantOptions.id))
      .where(inArray(variantValues.variantId, variantIds))
      .orderBy(asc(variantValues.optionId));
    for(const r of optRows)ids.set(r.variantId,[...(ids.get(r.variantId)??[]),r.optionId]);
    optionsByVariant = foldVariantOptionRows(optRows);
  }
  for (const product of productsMap.values()) {
    for (const variant of product.variants) {
      const rawOptions = optionsByVariant.get(variant.id);
      variant.options = buildVariantOptionsLabel(rawOptions);
      variant.name = buildVariantName(product.name, rawOptions);
    }
  }
  for (const product of productsMap.values()) {
    for (const variant of product.variants) {
      const option = hosted?.get(variant.id);
      if (hosted) {
        variant.price = option?.price ?? variant.price;
        variant.availability = option && !option.reason ? option.stock : 0;
        variant.unavailableReason = option?.reason ?? (option ? null : "Unavailable");
        variant.pickupEligible = !!option?.pickup;
      } else variant.availability = availability.get(variant.id) ?? 0;
    }
  }
  if(storefrontId&&productsMap.size){
    const overrides=await db.select().from(storefrontProductVisibility).where(and(eq(storefrontProductVisibility.storefrontId,storefrontId),inArray(storefrontProductVisibility.productId,[...productsMap.keys()])));
    for(const row of overrides){
      const product=productsMap.get(row.productId)!;
      if(row.merchandising.hideSoldOut&&!product.variants.some(v=>v.availability>0)){productsMap.delete(product.id);continue}
      Object.assign(product,{description:row.merchandising.description||product.description,collection:row.merchandising.collection,related:row.merchandising.related,seoTitle:row.seoTitle,seoDescription:row.seoDescription,serial:product.variants.some(v=>hosted?.get(v.id)?.serial)});
    }
  }
  const galleries=await loadGalleries(db,ctx.businessId,[...productsMap.keys()],true,limit!==undefined)
  for(const product of productsMap.values()){
    const groups=galleries.get(product.id)
    const gallery=publicGallery(groups,ctx.businessId)
    product.images=gallery.map(i=>limit?i.small:i.url)
    product.primaryImage=product.images[0]??null
    product.gallery=gallery
    if(!limit)for(const v of product.variants){
      v.gallery=publicGallery(groups,ctx.businessId,v.id,ids.get(v.id))
      v.imageIds=v.gallery.map(i=>i.id)
    }
  }
  return [...productsMap.values()];
}

// Sort before applying the page boundary. Reuse the checkout resolver so
// channel offers, quantity tiers and cost rules agree with the displayed price.
// Only resolve candidates covered by an active website rule. Plain catalogs
// keep their database-only price sort.
async function websitePriceOrder(ctx: StorefrontContext, where: ReturnType<typeof and>) {
  const locationId = await resolveKeyLocation(ctx.businessId, ctx.integrationId);
  const eligible = sql`exists (
    select 1 from price_list_assignments a
    join price_lists p on p.id=a.list_id and p.business_id=a.business_id
    join price_list_rules r on r.list_id=p.id and r.business_id=p.business_id
    where a.business_id=${ctx.businessId} and p.is_active
      and a.customer_id is null and a.group_id is null
      and (a.location_id is null or a.location_id=${locationId})
      and (a.channel is null or a.channel='custom_storefront')
      and r.min_quantity<=1 and (r.max_quantity is null or r.max_quantity>=1)
      and (r.variant_id is null or r.variant_id=${productVariants.id})
      and (r.product_id is null or r.product_id=${products.id})
      and (r.brand_id is null or r.brand_id=${products.brandId})
  )`;
  const overrides: Record<string,number> = {};
  let cursor = 0;
  for (;;) {
    const batch = await db.select({
      variantId: productVariants.id, unitPrice: productVariants.sellingPrice,
    }).from(products).innerJoin(productVariants, and(
      eq(productVariants.productId, products.id),
      eq(productVariants.businessId, ctx.businessId),
      eq(productVariants.status, "active"),
    )).where(and(where, eligible, gt(productVariants.id, cursor))).orderBy(asc(productVariants.id)).limit(1000);
    if (!batch.length) break;
    const prices = await resolvePriceListLines(db, {
      businessId: ctx.businessId, customerId: null, locationId, channel: "custom_storefront",
    }, batch.map(v => ({variantId:v.variantId, quantity:1, unitPrice:Number(v.unitPrice)})), { catalog: true });
    batch.forEach((v,index) => {
      const price = prices[index]?.unitPrice;
      if (price !== undefined && price !== Number(v.unitPrice)) overrides[v.variantId] = price;
    });
    if (batch.length < 1000) break;
    cursor = batch[batch.length-1]!.variantId;
  }
  if (!Object.keys(overrides).length) return undefined;
  return sql`(select min(coalesce((${JSON.stringify(overrides)}::jsonb ->> pv.id::text)::numeric,pv.selling_price))
    from product_variants pv where pv.product_id=${products.id} and pv.status='active')`;
}

export async function listStorefrontProducts(
  ctx: StorefrontContext,
  options: {
    sitemap?:boolean;collection?:string|undefined;
    search?: string | undefined;
    categoryId?: number | undefined;
    brandId?: number | undefined;
    sort?: "newest" | "price_asc" | "price_desc" | "name" | undefined;
    page?: number | undefined;
    pageSize?: number | undefined;
    /**
     * Hosted-storefront mode: when set, only products explicitly published
     * to this storefront are returned (opt-in visibility), and website-only
     * SEO overrides do not leak anything beyond public fields.
     */
    storefrontId?: number | undefined;
  } = {},
): Promise<{
  ids?:number[];products: StorefrontProduct[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(50, Math.max(1, options.pageSize ?? 20));

  const sitePolicy = await readPolicy(db,ctx.businessId,ctx.integrationId);
  const selected = sitePolicy?.product_ids;
  const filters = [
    ...(selected?[inArray(products.id,selected)]:[]),
    ...(options.storefrontId===undefined?[eq(products.productType,"physical"),sql`${products.trackingType} IS DISTINCT FROM 'serial'`]:[]),
    eq(products.businessId, ctx.businessId),
    eq(products.status, "active"),
  ];
  if (options.storefrontId !== undefined) {
    const hidden:number[]=[];
    const conditional=await db.select({id:storefrontProductVisibility.productId}).from(storefrontProductVisibility).where(and(eq(storefrontProductVisibility.storefrontId,options.storefrontId),eq(storefrontProductVisibility.published,true),sql`${storefrontProductVisibility.merchandising}->>'hideSoldOut'='true'`));
    if(conditional.length){
      const stock=await offers(await purchasePaths(options.storefrontId),{productIds:conditional.map(v=>v.id)});
      const available=new Set([...stock.values()].filter(v=>!v.reason).map(v=>v.productId));
      for(const entry of conditional)if(!available.has(entry.id))hidden.push(entry.id);
    }
    if(hidden.length)filters.push(sql`${products.id} not in (${sql.join(hidden.map(i=>sql`${i}`),sql`,`)})`);
    const visible = db
      .select({ productId: storefrontProductVisibility.productId })
      .from(storefrontProductVisibility)
      .where(
        and(
          eq(storefrontProductVisibility.storefrontId, options.storefrontId),
          options.collection?sql`${storefrontProductVisibility.merchandising}->>'collection'=${options.collection}`:undefined,
          eq(storefrontProductVisibility.published, true),scheduled(),
        ),
      );
    filters.push(inArray(products.id,visible));
  }
  if (options.search) {
    filters.push(
      or(
        ilike(products.name, `%${options.search}%`),
        ilike(products.description, `%${options.search}%`),
      )!,
    );
  }
  if (options.categoryId) {
    filters.push(eq(products.categoryId, options.categoryId));
  }
  if (options.brandId) {
    filters.push(eq(products.brandId, options.brandId));
  }

  if(options.sitemap&&options.storefrontId){
    const rows=await db.select({id:products.id}).from(products).where(and(...filters)).orderBy(asc(products.id)).limit(49000);
    return {products:[],total:rows.length,page,pageSize,ids:rows.map(r=>r.id)};
  }
  const channelSort = options.storefrontId === undefined && sitePolicy?.price_mode !== "base" &&
    (options.sort === "price_asc" || options.sort === "price_desc");
  const channelPrice = channelSort ? await websitePriceOrder(ctx, and(...filters)) : undefined;
  const price=channelPrice ?? sql`(select min(pv.selling_price) from product_variants pv where pv.product_id=${products.id} and pv.status='active')`;
  const [productsPage, totalRow] = await Promise.all([
    loadProducts(
      ctx,
      and(...filters),
      options.sort === "name"
        ? asc(products.name)
        : options.sort === "price_asc" || options.sort === "price_desc"
          ? (options.sort==="price_desc"?desc(price):asc(price))
          : options.storefrontId?sql`(select case when v.featured then 0 else 1 end from storefront_product_visibility v where v.storefront_id=${options.storefrontId} and v.product_id=${products.id}), (select v.sort_order from storefront_product_visibility v where v.storefront_id=${options.storefrontId} and v.product_id=${products.id}), ${products.id} desc`:desc(products.id),
      pageSize,
      (page - 1) * pageSize,
      options.storefrontId,
    ),
    db
      // This count reads products alone. Each row already has a unique ID.
      .select({ n: sql<number>`count(*)::int` })
      .from(products)
      .where(and(...filters)),
  ]);

  return {
    products: productsPage,
    total: totalRow[0]?.n ?? 0,
    page,
    pageSize,
  };
}

export async function getStorefrontProduct(
  ctx: StorefrontContext,
  productId: number,
  options: { storefrontId?: number | undefined } = {},
): Promise<StorefrontProduct | null> {
  if (options.storefrontId !== undefined) {
    const [visible] = await db
      .select({ id: storefrontProductVisibility.id })
      .from(storefrontProductVisibility)
      .where(
        and(
          eq(storefrontProductVisibility.storefrontId, options.storefrontId),
          eq(storefrontProductVisibility.productId, productId),
          eq(storefrontProductVisibility.published, true),scheduled(),
        ),
      )
      .limit(1);
    // Opt-in catalog: unpublished products are not addressable at all.
    if (!visible) return null;
  }
  const selected=(await readPolicy(db,ctx.businessId,ctx.integrationId))?.product_ids;
  if(selected&&!selected.includes(productId))return null;
  const found = await loadProducts(
    ctx,
    and(eq(products.businessId, ctx.businessId), eq(products.status,"active"),eq(products.id, productId),
       options.storefrontId===undefined?and(eq(products.productType,"physical"),sql`${products.trackingType} IS DISTINCT FROM 'serial'`):undefined),
    asc(products.id), undefined, undefined, options.storefrontId,
  );
  return found[0] ?? null;
}

// A curated website must not enumerate names from other product collections.
// Keep the full active directory for businesses using an unrestricted catalog.
async function selectedDirectory(ctx: StorefrontContext, field: "categoryId" | "brandId", storefrontId?: number) {
  const selected = (await readPolicy(db, ctx.businessId, ctx.integrationId))?.product_ids;
  if (storefrontId !== undefined) {
    const visible = db.select({ id: products[field] }).from(products)
      .innerJoin(storefrontProductVisibility, eq(storefrontProductVisibility.productId, products.id))
      .where(and(
        eq(products.businessId, ctx.businessId),
        eq(products.status, "active"),
        eq(storefrontProductVisibility.storefrontId, storefrontId),
        eq(storefrontProductVisibility.published, true),
        scheduled(),
      ));
    return inArray(field === "categoryId" ? categories.id : brands.id, visible);
  }
  if (!selected) return undefined;
  return inArray(field === "categoryId" ? categories.id : brands.id,
    db.select({ id: products[field] }).from(products).where(and(
      eq(products.businessId, ctx.businessId),
      eq(products.status, "active"),
      eq(products.productType,"physical"),
      sql`${products.trackingType} IS DISTINCT FROM 'serial'`,
      inArray(products.id,selected),
    )),
  );
}

export async function listStorefrontCategories(ctx: StorefrontContext, storefrontId?: number) {
  return db
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(
      and(eq(categories.businessId, ctx.businessId), eq(categories.status, "active"), await selectedDirectory(ctx, "categoryId", storefrontId)),
    )
    .orderBy(asc(categories.name));
}

export async function listStorefrontBrands(ctx: StorefrontContext, storefrontId?: number) {
  return db
    .select({ id: brands.id, name: brands.name })
    .from(brands)
    .where(and(eq(brands.businessId, ctx.businessId), eq(brands.status, "active"), await selectedDirectory(ctx, "brandId", storefrontId)))
    .orderBy(asc(brands.name));
}

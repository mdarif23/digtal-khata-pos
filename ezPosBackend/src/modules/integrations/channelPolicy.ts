import { sql } from "drizzle-orm";
import { websiteRules, type WebsiteRules } from "../commerce/websitePricing.js";
import { z } from "zod";
import { accountStatus } from "./merchantAccount.js";
import type { Request, Response } from "express";
import { db } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { getEntitlements, assertFeature } from "../../services/entitlements.js";

type Reader = Pick<typeof db, "execute">;
const schema = z
  .object({
    customerProfiles: z.boolean().optional(),
    categories: z.boolean().optional(),
    updatePrices: z.boolean().optional(),
    checkout: websiteRules.optional(),
    revision: z.number().int().nonnegative(),
    buffer: z.number().int().min(0).max(1000000),
    priceMode: z.enum(["base", "channel"]),
    currency: z.literal("BDT"),
    productIds: z.array(z.number().int().positive().max(2147483647)).max(5000).nullable(),
  })
  .strict();

export async function readPolicy(reader: Reader, businessId: number, id: number | null) {
  if (!id) return;
  const {
    rows: [p],
  } = await reader.execute<{
    revision: number;
    location_id: number;
    buffer: number;
    product_ids: number[] | null;
    price_mode: string;
    checkout: WebsiteRules | null;
  }>(sql`
 SELECT revision,location_id,buffer,product_ids,price_mode,checkout FROM channel_policies WHERE business_id=${businessId} AND integration_id=${id}`);
  return p;
}

export async function channelPolicy(req: Request, res: Response) {
  const business = getBusinessId(req),
    id = Number(req.params.integrationId);
  if (!Number.isSafeInteger(id) || id < 1)
    return res.status(400).json({ success: false, message: "Invalid store." });
  try {
    const data = await db.transaction(async (tx) => {
      const {
        rows: [site],
      } = await tx.execute<{
        location_id: number;
        platform: string;
        profiles: boolean;
        categories: boolean;
        prices: boolean;
      }>(sql`SELECT l.id location_id,i.platform,coalesce(i.sync_policy->>'categories'='approved',false) categories,coalesce(i.customer_sync_enabled AND i.sync_policy->>'customerProfiles'='approved',false) profiles,coalesce(i.sync_policy->>'mappedPrices'='approved',false) prices FROM integrations i JOIN locations l
 ON l.business_id=i.business_id AND l.id=i.location_id AND l.status='active'
 WHERE i.id=${id} AND i.business_id=${business} AND i.status='connected' FOR UPDATE OF i`);
      if (!site) throw new ConflictError("Choose a connected store with an active stock location.");
      const current = await readPolicy(tx, business, id);
      const canApprove = site.platform === "woocommerce" && req.membership?.permissions.includes("*");
      if (req.method === "GET") {
        const query = z
          .object({
            q: z.string().trim().max(100).default(""),
            after: z.coerce.number().int().min(0).max(2147483647).default(0),
          })
          .safeParse(req.query);
        if (!query.success) throw new BadRequestError("Check the product search and page.");
        const { q, after } = query.data;
        const { rows: catalog } = await tx.execute<{
          id: number;
          name: string;
          matched: boolean;
        }>(sql`SELECT p.id,p.name,
 (SELECT string_agg(v.sku,', ' ORDER BY v.id) FROM product_variants v WHERE v.product_id=p.id AND v.status='active') skus,
 (SELECT cp.stage FROM channel_publications cp WHERE cp.product_id=p.id AND cp.integration_id=${id}) stage,
 (p.product_type IS DISTINCT FROM 'physical' OR p.tracking_type='serial' OR NOT EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND v.status='active')
 OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND v.status='active' AND (trim(v.sku)='' OR v.selling_price<=0))) unsupported,
 EXISTS(SELECT 1 FROM integration_product_mappings m WHERE m.integration_id=${id} AND m.ez_product_id=p.id) matched
 FROM products p WHERE p.business_id=${business} AND p.status='active' AND p.id>${after}
 AND (${q}='' OR strpos(lower(p.name),lower(${q}))>0 OR EXISTS(
  SELECT 1 FROM product_variants pv WHERE pv.product_id=p.id AND pv.status='active' AND strpos(lower(pv.sku),lower(${q}))>0))
 ORDER BY p.id LIMIT 101`);
        return {
          ...(canApprove
            ? { categories: site.categories, customerProfiles: site.profiles, updatePrices: site.prices }
            : {}),
          ...(site.platform === "custom_storefront" && req.membership?.permissions.includes("*")
            ? {
                merchant: await accountStatus(tx, business),
                checkout: current?.checkout ?? {
                  returnOrigin: null,
                  branches: [],
                  deliveryFee: 0,
                  freeFrom: null,
                  taxPercent: 0,
                  promotion: null,
                },
              }
            : {}),
          revision: current?.revision ?? 0,
          buffer: current?.buffer ?? 0,
          priceMode: current?.price_mode ?? "channel",
          productIds: current?.product_ids ?? null,
          currency: "BDT",
          locationId: site.location_id,
          catalog: catalog.slice(0, 100),
          nextProduct: catalog.length > 100 ? catalog[99]!.id : null,
        };
      }
      const change = schema.safeParse(req.body);
      if (!change.success)
        throw new BadRequestError("Check the product list, BDT pricing and stock buffer.");
      const p = change.data;
      if (p.revision !== (current?.revision ?? 0))
        throw new ConflictError("Store settings changed. Refresh before saving.");
      await assertFeature(
        await getEntitlements(business, tx),
        site.platform === "woocommerce" ? "woocommerceIntegration" : "storefrontApi",
      );
      if (
        p.categories !== undefined ||
        p.customerProfiles !== undefined ||
        p.updatePrices !== undefined
      ) {
        if (!canApprove) throw new BadRequestError("Only the owner can approve WooCommerce exports.");
        const profile = p.customerProfiles ?? site.profiles,
          price = p.updatePrices ?? site.prices;
        await tx.execute(sql`UPDATE integrations SET customer_sync_enabled=${profile},
          sync_policy=coalesce(sync_policy,'{}'::jsonb) || ${JSON.stringify({ categories: (p.categories ?? site.categories) ? "approved" : "off", customerProfiles: profile ? "approved" : "off", mappedPrices: price ? "approved" : "off" })}::jsonb
          WHERE id=${id} AND business_id=${business}`);
      }
      if (p.productIds?.length) {
        const found =
          await tx.execute(sql`SELECT id FROM products WHERE business_id=${business} AND status='active'
 AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(p.productIds)}::jsonb)::integer)`);
        if (found.rowCount !== p.productIds.length)
          throw new BadRequestError("Choose unique active products belonging to this business.");
      }
      await tx.execute(sql`INSERT INTO channel_policies(integration_id,business_id,location_id,revision,buffer,product_ids,price_mode)
 VALUES(${id},${business},${site.location_id},${p.revision + 1},${p.buffer},
 CASE WHEN ${p.productIds === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(p.productIds ?? [])}::jsonb)::integer) END,${p.priceMode})
 ON CONFLICT(integration_id) DO UPDATE SET revision=excluded.revision,buffer=excluded.buffer,location_id=excluded.location_id,
 product_ids=excluded.product_ids,price_mode=excluded.price_mode,updated_at=now()`);
      if (p.checkout) {
        if (site.platform !== "custom_storefront" || !req.membership?.permissions.includes("*"))
          throw new BadRequestError("Only the website owner can configure checkout.");
        const ids = [site.location_id, ...p.checkout.branches];
        const found = await tx.execute(
          sql`SELECT id FROM locations WHERE business_id=${business} AND status='active' AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::int) FOR SHARE`,
        );
        if (found.rowCount !== ids.length)
          throw new BadRequestError("Select distinct active branches for this business.");
        await tx.execute(
          sql`UPDATE channel_policies SET checkout=${JSON.stringify(p.checkout)}::jsonb WHERE integration_id=${id} AND business_id=${business}`,
        );
      }
      await tx.execute(sql`UPDATE integrations SET sync_after=now() WHERE id=${id}`);
      await recordAuditInTx(tx, {
        businessId: business,
        actorUserId: req.user!.id,
        action: "integration.policy",
        entityType: "integration",
        entityId: id,
        metadata: {
          revision: p.revision + 1,
          priceMode: p.priceMode,
          buffer: p.buffer,
          selected: p.productIds?.length ?? "all",
          checkout: p.checkout
            ? { ...p.checkout, promotion: p.checkout.promotion?.percent ?? null }
            : undefined,
          categories: p.categories ?? site.categories,
          customerProfiles: p.customerProfiles ?? site.profiles,
          updatePrices: p.updatePrices ?? site.prices,
        },
      });
      return { revision: p.revision + 1 };
    });
    return res.json({
      success: true,
      data,
      message: "Store settings saved. Sync stock and review prices.",
    });
  } catch (error) {
    sendSafeError(res, error, "Unable to verify store settings.");
  }
}

import { isWooDraft, knownWooStatus, matchesWooAmount, matchesWooLines } from "./wooComparison.js";
import { nightlyReport } from "./nightly.js";
import {notifyIntegrationFailure} from "../../services/notifications.js";
import { createHash, randomUUID } from "node:crypto";
import { readPolicy } from "./channelPolicy.js";
import { integrationPaused } from "../../config/integrationStops.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolvePriceListLines } from "../pricing/priceLists.service.js";
import { and, asc, eq, gt, inArray, isNotNull, lte, sql, or } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { integrationCredentials } from "../../db/schema/integrationSync.js";
import {
  integrationOrderMappings,
  integrationProductMappings,
  integrationSyncJobs,
  integrationSyncLogs,
  integrationVariantMappings,
} from "../../db/schema/integrationSync.js";
import { integrations } from "../../db/schema/integrations.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { sales } from "../../db/schema/sales.js";
import { computeSubscriptionState } from "../../utils/subscription.js";
import { businesses } from "../../db/schema/businesses.js";
import { getOnlineAvailability } from "../commerce/reservations.service.js";
import { products } from "../../db/schema/products.js";
import { customers } from "../../db/schema/customers.js";
import { locations } from "../../db/schema/locations.js";
import { decryptSecret, encryptSecret } from "../../utils/encryption.js";
import { assertPublicStoreUrl } from "../../utils/validateStoreUrl.js";
import {
  WoocommerceApiError,
  WoocommerceClient,
  mapProductToWc,
} from "./adapters/woocommerce/woocommerce.client.js";
import {publishRealtime} from "../realtime/realtime.service.js";
import { cancelOnlineOrderInTx, createOnlineOrder } from "../commerce/orders.service.js";
import { BadRequestError, NotFoundError, ConflictError } from "../../utils/handleError.js";
import {
  assertFeature,
  assertWithinStoreLimit,
  countConnectedStores,
  getEntitlements,
  planHasFeature,
} from "../../services/entitlements.js";

/**
 * Integration management + sync engine (Phase 9.3). WooCommerce-specific
 * behavior lives in the adapter; this service orchestrates connection,
 * the sync queue, webhooks, and inventory push for ANY platform.
 */

/** The old default true flag is insufficient evidence of consent. */
export const customerExportApproved = and(
  eq(integrations.customerSyncEnabled, true),
  sql`${integrations.syncPolicy}->>'customerProfiles' = 'approved'`,
)!;

class SyncStopped extends ConflictError {
  constructor() {
    super("Integration is disconnected, paused or no longer approved.");
  }
}

// Adapter response text and SQL errors can include credentials or shopper data.
function syncFailure(err: unknown): string {
  if (err instanceof WoocommerceApiError)
    return "WooCommerce request failed (HTTP " + err.status + "). Check the store and permissions.";
  if (err instanceof SyncStopped || err instanceof BadRequestError) return err.message;
  return "Sync incomplete. Review the order, mappings and stock before retrying.";
}

async function logSync(
  integrationId: number,
  businessId: number,
  entry: {
    jobType: string;
    direction: "push" | "pull" | "webhook";
    entityType?: string;
    entityId?: number | null;
    status: "success" | "error";
    message?: string;
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(integrationSyncLogs).values({
    integrationId,
    businessId,
    jobType: entry.jobType,
    direction: entry.direction,
    entityType: entry.entityType ?? null,
    entityId: entry.entityId ?? null,
    status: entry.status,
    message: entry.message ?? null,
    payload: entry.payload ?? null,
  });
}

async function enqueueJob(
  businessId: number,
  integrationId: number,
  jobType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db
    .insert(integrationSyncJobs)
    .values({
      businessId,
      integrationId,
      jobType,
      payload,
      sourceKey:
        jobType + ":" + String(payload.wcOrderId ?? payload.saleId ?? payload.productId ?? "store"),
    })
    .onConflictDoNothing();
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export interface ConnectResult {
  integrationId: number;
  webhookDeliveryUrl: string;
}

export async function connectWoocommerceStore(
  businessId: number,
  input: {
    name: string;
    storeUrl: string;
    consumerKey: string;
    consumerSecret: string;
    locationId?: number | null | undefined;
  },
): Promise<ConnectResult> {
  // Plan entitlements: WooCommerce integration + connected-store limit.
  const entitlements = await getEntitlements(businessId);
  await assertFeature(entitlements, "woocommerceIntegration");
  assertWithinStoreLimit(entitlements, await countConnectedStores(businessId));

  // SSRF guard: the store URL drives authenticated server-side requests, so
  // it must be a public http(s) host before anything is persisted or sent.
  if (input.locationId != null) {
    const [location] = await db
      .select({ id: locations.id })
      .from(locations)
      .where(
        and(
          eq(locations.id, input.locationId),
          eq(locations.businessId, businessId),
          eq(locations.status, "active"),
        ),
      );
    if (!location) throw new BadRequestError("Select an active location for this business.");
  }
  const storeUrl = await assertPublicStoreUrl(input.storeUrl);
  const webhookToken = randomBytes(24).toString("hex");
  const webhookSecret = randomBytes(24).toString("hex");

  // Validate against the real store BEFORE persisting anything.
  const client = new WoocommerceClient({
    storeUrl,
    consumerKey: input.consumerKey,
    consumerSecret: input.consumerSecret,
  });
  try {
    await client.validateConnection();
  } catch (err) {
    const message =
      err instanceof WoocommerceApiError
        ? `WooCommerce rejected the credentials (HTTP ${err.status}).`
        : "Could not reach the WooCommerce store with these credentials.";
    throw new ConflictError(message);
  }

  const integrationId = await db.transaction(async (tx) => {
    const [current] = await tx
      .select({ mode: businesses.mode })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("update");
    if (!current || current.mode === "physical_only")
      throw new ConflictError("Online selling is disabled.");
    const access = await getEntitlements(businessId, tx);
    await assertFeature(access, "woocommerceIntegration");
    if (computeSubscriptionState(access.subscription).accessMode !== "full") throw new SyncStopped();
    const [used] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(integrations)
      .where(
        and(eq(integrations.businessId, businessId), sql`${integrations.status} <> 'disconnected'`),
      );
    assertWithinStoreLimit(access, used?.n ?? 0);
    const [branch] = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(
        and(
          eq(locations.businessId, businessId),
          eq(locations.status, "active"),
          input.locationId ? eq(locations.id, input.locationId) : eq(locations.isDefault, true),
        ),
      );
    if (!branch) throw new BadRequestError("Select an active stock location.");
    const matches = await tx
      .select()
      .from(integrations)
      .where(
        and(
          eq(integrations.businessId, businessId),
          eq(integrations.platform, "woocommerce"),
          eq(integrations.storeUrl, storeUrl),
        ),
      )
      .for("update");
    if (
      matches.length > 1 ||
      matches.some((s) => s.status !== "disconnected" || (s.locationId ?? branch.id) !== branch.id)
    )
      throw new ConflictError(
        "This store already exists. Disconnect it first and reconnect using the original stock location.",
      );
    const values = {
      businessId,
      platform: "woocommerce" as const,
      name: input.name,
      storeUrl,
      locationId: branch.id,
      status: "paused" as const,
      customerSyncEnabled: false,
      webhookToken,
      webhookSecret,
      verifiedAt: null,
      hookIds: [] as number[],
      updatedAt: new Date(),
      syncPolicy: {
        products: "push",
        price: "ezpos_master",
        description: "wc_master",
        inventory: "ezpos_master",
      },
    };
    const existing = matches[0];
    if (existing)
      await tx
        .delete(integrationCredentials)
        .where(eq(integrationCredentials.integrationId, existing.id));
    const [integration] = existing
      ? await tx
          .update(integrations)
          .set(values)
          .where(eq(integrations.id, existing.id))
          .returning({ id: integrations.id })
      : await tx
          .insert(integrations)
          .values({ ...values, orderCursor: new Date() })
          .returning({ id: integrations.id });
    if (!integration) throw new Error("Integration insert returned no row.");
    await tx.insert(integrationCredentials).values({
      businessId,
      integrationId: integration.id,
      ...encryptSecret(
        JSON.stringify({
          consumerKey: input.consumerKey,
          consumerSecret: input.consumerSecret,
        }),
      ),
    });
    return integration.id;
  });

  // A credential check alone does not establish order delivery.
  const deliveryUrl = envBackendUrl() + "/api/integrations/woocommerce/webhook/" + webhookToken;
  try {
    const ids: number[] = [];
    for (const topic of ["order.created", "order.updated"] as const) {
      const hook = await client.createWebhook(webhookSecret, deliveryUrl, topic);
      if (!Number.isSafeInteger(hook.id) || hook.id <= 0 || ids.includes(hook.id))
        throw new Error("Invalid subscription.");
      ids.push(hook.id);
      const saved = await db
        .update(integrations)
        .set({ hookIds: [...ids] })
        .where(
          and(
            eq(integrations.id, integrationId),
            eq(integrations.webhookToken, webhookToken),
            eq(integrations.status, "paused"),
          ),
        )
        .returning({ id: integrations.id });
      if (!saved.length) {
        await client.removeOwnedHook(hook.id, topic, deliveryUrl);
        throw new SyncStopped();
      }
      if (!hook.active) throw new Error("Inactive or inconsistent subscription.");
    }
  } catch {
    await db
      .update(integrations)
      .set({ status: "error", updatedAt: new Date() })
      .where(
        and(
          eq(integrations.id, integrationId),
          eq(integrations.webhookToken, webhookToken),
          eq(integrations.status, "paused"),
        ),
      );
    const message =
      "WooCommerce order registration failed. Check webhook permissions, disconnect the failed link and reconnect.";
    await logSync(integrationId, businessId, {
      jobType: "webhook_register",
      direction: "push",
      status: "error",
      message,
    });
    throw new ConflictError(message);
  }
  const [connected] = await db
    .update(integrations)
    .set({ status: "connected", updatedAt: new Date() })
    .where(
      and(
        eq(integrations.id, integrationId),
        eq(integrations.webhookToken, webhookToken),
        eq(integrations.status, "paused"),
      ),
    )
    .returning({ id: integrations.id });
  if (!connected) throw new SyncStopped();

  await logSync(integrationId, businessId, {
    jobType: "connect",
    direction: "push",
    entityType: "integration",
    entityId: integrationId,
    status: "success",
    message: "Store connected.",
  });

  return { integrationId, webhookDeliveryUrl: deliveryUrl };
}

export async function disconnectIntegration(businessId: number, integrationId: number): Promise<void> {
  const { owned, credential } = await db.transaction(async (tx) => {
    const [owned] = await tx
      .select()
      .from(integrations)
      .where(and(eq(integrations.id, integrationId), eq(integrations.businessId, businessId)))
      .for("update");
    if (!owned) throw new NotFoundError("Integration not found.");
    await tx
      .update(integrations)
      .set({
        status: "disconnected",
        customerSyncEnabled: false,
        webhookSecret: null,
        webhookToken: null,
        verifiedAt: null,
        hookIds: [],
        updatedAt: new Date(),
      })
      .where(eq(integrations.id, integrationId));
    await tx.execute(
      sql`UPDATE storefront_api_keys SET suspended_at=now() WHERE business_id=${businessId} AND integration_id=${integrationId} AND revoked_at IS NULL AND suspended_at IS NULL`,
    );
    await tx.execute(sql`UPDATE channel_reconciliation_runs SET status='cancelled',completed_at=now() WHERE integration_id=${integrationId} AND completed_at IS NULL AND status IN ('queued','running','retrying')`);
    const [credential] = await tx
      .delete(integrationCredentials)
      .where(eq(integrationCredentials.integrationId, integrationId))
      .returning();
    await tx
      .update(integrationSyncJobs)
      .set({ status: "cancelled", lastError: "Store disconnected.", updatedAt: new Date() })
      .where(
        and(
          eq(integrationSyncJobs.integrationId, integrationId),
          or(eq(integrationSyncJobs.status, "queued"), eq(integrationSyncJobs.status, "running")),
        ),
      );
    return { owned, credential };
  });
  if (owned.platform === "woocommerce" && owned.storeUrl && credential) {
    let remaining = owned.hookIds.length;
    try {
      const access = JSON.parse(decryptSecret({ ...credential, keyVersion: 1 }));
      const client = new WoocommerceClient({
        ...access,
        storeUrl: await assertPublicStoreUrl(owned.storeUrl),
      });
      const callback = envBackendUrl() + "/api/integrations/woocommerce/webhook/" + owned.webhookToken;
      for (const [index, id] of owned.hookIds.entries()) {
        try {
          const topic = ["order.created", "order.updated"][index];
          if (owned.webhookToken && topic && await client.removeOwnedHook(id, topic, callback)) remaining--;
        } catch {
          /* review remotely */
        }
      }
    } catch {
      /* local revocation takes precedence */
    }
    if (remaining || !owned.hookIds.length)
      await logSync(integrationId, businessId, {
        jobType: "webhook_cleanup",
        direction: "push",
        status: "error",
        message: "Check and remove old ezPos webhooks in WooCommerce. Revoke the old REST key.",
      });
  }
  await logSync(integrationId, businessId, {
    jobType: "disconnect",
    direction: "push",
    status: "success",
    message: "Store disconnected. Order history preserved.",
  });
}

export async function clientFor(
  integrationId: number,
  purpose: "catalog" | "customer" | "order" = "catalog",
): Promise<WoocommerceClient> {
  const [integration] = await db
    .select({
      token: integrations.webhookToken,
      hookIds: integrations.hookIds,
      verified: integrations.verifiedAt,
      storeUrl: integrations.storeUrl,
      businessId: integrations.businessId,
      status: integrations.status,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
  if (!integration?.storeUrl) {
    throw new NotFoundError("Integration not found.");
  }
  if (integration.status !== "connected") throw new SyncStopped();
  if (purpose !== "order" && integration.hookIds.length && !integration.verified)
    throw new ConflictError(
      "Waiting for a signed WooCommerce delivery. Check the callback URL and send a test order.",
    );
  const [credential] = await db
    .select()
    .from(integrationCredentials)
    .where(eq(integrationCredentials.integrationId, integrationId));
  if (!credential) {
    throw new NotFoundError("Integration credentials not found.");
  }
  const decrypted = JSON.parse(
    decryptSecret({
      cipherText: credential.cipherText,
      iv: credential.iv,
      authTag: credential.authTag,
      keyVersion: 1,
    }),
  ) as { consumerKey: string; consumerSecret: string };
  const initialPolicy = await readPolicy(db, integration.businessId, integrationId);
  return new WoocommerceClient({ ...decrypted, storeUrl: integration.storeUrl }, fetch, async () => {
    if (purpose !== "order" && integrationPaused("EXPORTS", integration.businessId)) {
      throw new SyncStopped();
    }
    if (purpose === "customer" && integrationPaused("CUSTOMERS", integration.businessId)) {
      throw new SyncStopped();
    }
    // Recheck each request, including a write following a customer lookup.
    const entitlement = await getEntitlements(integration.businessId);
    if (
      !planHasFeature(entitlement, "woocommerceIntegration") ||
      computeSubscriptionState(entitlement.subscription).accessMode !== "full"
    )
      throw new SyncStopped();
    const [active] = await db
      .select({ id: integrations.id })
      .from(integrations)
      .innerJoin(businesses, eq(businesses.id, integrations.businessId))
      .where(
        and(
          eq(integrations.id, integrationId),
          eq(integrations.status, "connected"),
          sql`${integrations.webhookToken} IS NOT DISTINCT FROM ${integration.token}`,
          eq(businesses.status, "active"),
          sql`businesses.mode <> 'physical_only'`,
          eq(integrations.businessId, integration.businessId),
          purpose === "customer" ? customerExportApproved : undefined,
        ),
      );
    if (!active) throw new SyncStopped();
    if (
      purpose === "catalog" &&
      (await readPolicy(db, integration.businessId, integrationId))?.revision !== initialPolicy?.revision
    )
      throw new SyncStopped();
  });
}

// ---------------------------------------------------------------------------
// Product push + inventory push
// ---------------------------------------------------------------------------

async function checkExportLinks(businessId: number, integrationId: number) {
  // Check the full mapping before the first remote write, including duplicates
  // split across stock pages. Older simple products can lack a variant link.
  const conflicts = await db.execute(sql`
    WITH parents AS (
      SELECT ez_product_id, external_product_id FROM integration_product_mappings
      WHERE integration_id=${integrationId} AND business_id=${businessId}
    ), links AS (
      SELECT m.external_product_id, m.external_variation_id, p.external_product_id AS parent
      FROM integration_variant_mappings m
      LEFT JOIN product_variants v ON v.id=m.ez_variant_id AND v.business_id=m.business_id
      LEFT JOIN parents p ON p.ez_product_id=v.product_id
      WHERE m.integration_id=${integrationId} AND m.business_id=${businessId}
    )
    SELECT 1 FROM parents GROUP BY external_product_id HAVING count(*)>1
    UNION ALL SELECT 1 FROM links WHERE parent IS NULL OR
      (external_product_id IS NOT NULL AND external_product_id<>parent)
    UNION ALL SELECT 1 FROM links GROUP BY parent,external_variation_id HAVING count(*)>1
    LIMIT 1`);
  if (conflicts.rowCount) {
    throw new ConflictError("Review duplicate or mismatched WooCommerce product and variation links before exporting.");
  }
}

/** Pushes all not-yet-mapped active products of the business to the store. */
async function pushMappedListPrices(
  client: WoocommerceClient,
  businessId: number,
  integrationId: number,
  locationId: number,
) {
  await checkExportLinks(businessId, integrationId);
  const [simple, variations] = await Promise.all([
    db
      .select({
        variantId: productVariants.id,
        unitPrice: productVariants.sellingPrice,
        externalProductId: integrationProductMappings.externalProductId,
      })
      .from(integrationProductMappings)
      .innerJoin(
        products,
        and(
          eq(products.id, integrationProductMappings.ezProductId),
          eq(products.businessId, businessId),
          sql`NOT coalesce(${products.hasVariants}, false)`,
        ),
      )
      .innerJoin(
        productVariants,
        and(
          eq(productVariants.productId, products.id),
          eq(productVariants.businessId, businessId),
          eq(productVariants.isDefault, true),
          eq(productVariants.status, "active"),
        ),
      )
      .where(
        and(
          eq(integrationProductMappings.businessId, businessId),
          eq(integrationProductMappings.integrationId, integrationId),
        ),
      ),
    db
      .select({
        variantId: productVariants.id,
        unitPrice: productVariants.sellingPrice,
        externalProductId: integrationVariantMappings.externalProductId,
        externalVariationId: integrationVariantMappings.externalVariationId,
      })
      .from(integrationVariantMappings)
      .innerJoin(
        productVariants,
        and(
          eq(productVariants.id, integrationVariantMappings.ezVariantId),
          eq(productVariants.businessId, businessId),
          eq(productVariants.status, "active"),
        ),
      )
      .where(
        and(
          eq(integrationVariantMappings.businessId, businessId),
          eq(integrationVariantMappings.integrationId, integrationId),
          isNotNull(integrationVariantMappings.externalVariationId),
          isNotNull(integrationVariantMappings.externalProductId),
        ),
      ),
  ]);
  const policy = await readPolicy(db, businessId, integrationId);
  const mapped = [...simple.map((row) => ({ ...row, externalVariationId: null })), ...variations];
  const prices = await resolvePriceListLines(
    db,
    {
      businessId,
      locationId,
      customerId: null,
      channel: "woocommerce",
    },
    mapped.map((row) => ({ variantId: row.variantId, quantity: 1, unitPrice: row.unitPrice })),
    { catalog: true },
  );
  const visible = policy?.product_ids
    ? new Set(
        (
          await db
            .select({ id: productVariants.id })
            .from(productVariants)
            .where(
              and(
                eq(productVariants.businessId, businessId),
                inArray(productVariants.productId, policy.product_ids),
              ),
            )
        ).map((v) => v.id),
      )
    : null;
  let pushed = 0;
  let failed = false;
  for (const [index, row] of mapped.entries()) {
    if (visible && !visible.has(row.variantId)) continue;
    const price = policy?.price_mode === "base" ? null : prices[index];
    const amount = Number(price?.unitPrice ?? row.unitPrice);
    if (!Number.isFinite(amount) || amount <= 0) {
      failed = true;
      continue;
    }
    const endpoint = row.externalVariationId
      ? `/products/${row.externalProductId}/variations/${row.externalVariationId}`
      : `/products/${row.externalProductId}`;
    try {
      await client.request("PUT", endpoint, { regular_price: amount.toFixed(2) });
      await logSync(integrationId, businessId, {
        jobType: "product_push",
        direction: "push",
        entityType: "variant",
        entityId: row.variantId,
        status: "success",
        payload: { priceListId: price?.source.listId ?? null, regularPrice: amount },
      });
      pushed += 1;
    } catch (error) {
      if (error instanceof SyncStopped) throw error;
      failed = true;
      await logSync(integrationId, businessId, {
        jobType: "product_push",
        direction: "push",
        entityType: "variant",
        entityId: row.variantId,
        status: "error",
        message: syncFailure(error),
      });
    }
  }
  if (failed) throw new ConflictError("Some prices could not be published. Review the activity log.");
  return pushed;
}

// Only attach a top-level category on new listings. A stable slug makes
// a retry safe if WooCommerce accepted the write before the connection dropped.
async function exportCategory(client: WoocommerceClient, business: number, id: number) {
  const {rows:[local]}=await db.execute<{name:string}>(sql`SELECT name FROM categories WHERE business_id=${business} AND id=${id} AND parent_id IS NULL AND coalesce(status,'active')='active'`);
  if(!local) return;
  type Category = {id:number;slug:string;name:string;parent:number};
  const slug="ezpos-"+business+"-"+id;
  const path="/products/categories";
  const matches=await client.request<Category[]>("GET",path+"?slug="+slug+"&hide_empty=false");
  if(!Array.isArray(matches)||matches.length>1) throw new BadRequestError("Review the WooCommerce category before retrying.");
  const remote=matches[0]??await client.request<Category>("POST",path,{name:local.name,slug,parent:0});
  if(!Number.isSafeInteger(remote.id)||remote.id<=0||remote.slug!==slug||remote.name!==local.name||remote.parent!==0)
    throw new BadRequestError("The WooCommerce category differs. Review the category or disable category export.");
  return remote.id;
}

export async function pushProducts(
  integrationId: number,
  options: { updateMappedPrices?: boolean } = {},
): Promise<number> {
  const categoryIds = new Map<number,number>();
  const [integration] = await db
    .select({
      categories: sql<boolean>`sync_policy->>'categories'='approved'`,
      businessId: integrations.businessId,
      locationId: integrations.locationId,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
  if (!integration) throw new NotFoundError("Integration not found.");
  const businessId = integration.businessId;
  // Entitlement expiry: skip silently (logged) — historical data and the
  // billing portal stay reachable, only outbound sync pauses.
  const entitlements = await getEntitlements(businessId);
  if (
    computeSubscriptionState(entitlements.subscription).accessMode !== "full" ||
    !planHasFeature(entitlements, "woocommerceIntegration")
  ) {
    await logSync(integrationId, businessId, {
      jobType: "entitlement",
      direction: "push",
      status: "error",
      message: "Plan no longer includes WooCommerce integration — sync paused.",
    });
    return 0;
  }
  const client = await clientFor(integrationId);

  const locationId =
    integration.locationId ??
    (
      await db
        .select({ id: locations.id })
        .from(locations)
        .where(and(eq(locations.businessId, businessId), eq(locations.isDefault, true)))
        .limit(1)
    )[0]?.id;
  if (!locationId) throw new Error("Business has no location to sync stock from.");

  // Bound manual publication by whole products. Never split an option set at
  // the joined-row boundary and mark the truncated parent as exported.
  const policy = await readPolicy(db, businessId, integrationId);
  const pendingProducts = db
    .select({ id: products.id })
    .from(products)
    .where(
      and(
        eq(products.businessId, businessId),
        eq(products.status, "active"),
        policy?.product_ids ? inArray(products.id, policy.product_ids) : undefined,
        sql`(NOT EXISTS (SELECT 1 FROM integration_product_mappings m
      WHERE m.integration_id = ${integrationId} AND m.ez_product_id = products.id)
      OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id=products.id AND v.status='active'
       AND NOT EXISTS (SELECT 1 FROM integration_variant_mappings mv WHERE mv.integration_id=${integrationId} AND mv.ez_variant_id=v.id)))`,
      ),
    )
    .orderBy(
      sql`(SELECT changed_at FROM channel_publications cp WHERE cp.integration_id=${integrationId} AND cp.product_id=products.id) NULLS FIRST`,
      asc(products.id),
    )
    .limit(100);
  const rows = await db
    .select({
      productId: products.id,
      name: products.name,
      description: products.description,
      hasVariants: products.hasVariants,
      kind: sql<
        string | null
      >`CASE WHEN ${products.trackingType}='serial' THEN NULL ELSE ${products.productType} END`,
      variantId: productVariants.id,
      sku: productVariants.sku,
      price: productVariants.sellingPrice,
      isDefault: productVariants.isDefault,
      categoryId: products.categoryId,
      imageUrl: sql<string | null>`(
        SELECT pi.image_url FROM product_images pi
        WHERE pi.product_id = ${products.id} AND pi.visible AND pi.option_id IS NULL
        ORDER BY pi.is_primary DESC, pi.sort_order ASC LIMIT 1
      )`,
    })
    .from(products)
    .leftJoin(
      productVariants,
      and(eq(productVariants.productId, products.id), eq(productVariants.status, "active")),
    )
    .where(inArray(products.id, pendingProducts))
    .orderBy(asc(products.id), asc(productVariants.id));

  const pushLines = rows.flatMap((row) =>
    row.variantId == null
      ? []
      : [
          {
            variantId: row.variantId,
            quantity: 1,
            unitPrice: Number(row.price ?? 0),
          },
        ],
  );
  const availability = await getOnlineAvailability(
    businessId,
    locationId,
    integrationId,
    pushLines.map((line) => line.variantId),
  );
  const listedPrices =
    policy?.price_mode === "base"
      ? []
      : await resolvePriceListLines(
          db,
          {
            businessId,
            locationId,
            customerId: null,
            channel: "woocommerce",
          },
          pushLines,
          { catalog: true },
        );
  const listedByVariant = new Map(
    pushLines.map((line, index) => [line.variantId, listedPrices[index]?.unitPrice ?? line.unitPrice]),
  );

  const updatedPrices = options.updateMappedPrices
    ? await pushMappedListPrices(client, businessId, integrationId, locationId)
    : 0;

  // Group rows per product.
  const grouped = new Map<
    number,
    {
      productId: number;
      name: string;
      description: string | null;
      hasVariants: boolean;
      kind: string | null;
      categoryId: number | null;
      imageUrl: string | null;
      lines: {
        variantId: number;
        sku: string;
        price: number;
        isDefault: boolean;
        available: number;
      }[];
    }
  >();
  for (const row of rows) {
    let entry = grouped.get(row.productId);
    if (!entry) {
      entry = {
        productId: row.productId,
        name: row.name,
        description: row.description,
        hasVariants: row.hasVariants ?? false,
        kind: row.kind,
        categoryId: row.categoryId,
        imageUrl: row.imageUrl,
        lines: [],
      };
      grouped.set(row.productId, entry);
    }
    if (row.variantId) {
      entry.lines.push({
        variantId: row.variantId,
        sku: row.sku ?? "",
        price: listedByVariant.get(row.variantId) ?? Number(row.price ?? 0),
        isDefault: row.isDefault === true,
        available: availability.get(row.variantId) ?? 0,
      });
    }
  }

  let pushed = 0,
    incomplete = 0;
  for (const entry of grouped.values()) {
    const claim = await db.execute(sql`INSERT INTO channel_publications(integration_id,product_id,stage)
      VALUES(${integrationId},${entry.productId},'publishing') ON CONFLICT(integration_id,product_id)
      DO UPDATE SET stage='publishing',changed_at=now() WHERE channel_publications.stage<>'publishing'
      OR channel_publications.changed_at<now()-interval '30 minutes' RETURNING product_id`);
    if (!claim.rowCount) {
      incomplete++;
      continue;
    }
    const finish = async (stage: string) =>
      db.execute(sql`UPDATE channel_publications SET stage=${stage},changed_at=now()
      WHERE integration_id=${integrationId} AND product_id=${entry.productId}`);
    try {
      if (
        entry.kind !== "physical" ||
        !entry.lines.length ||
        (!entry.hasVariants && entry.lines.length > 1) ||
        entry.lines.some(
          (l) => !l.sku.trim() || l.sku.trim() !== l.sku || !Number.isFinite(l.price) || l.price <= 0,
        ) ||
        new Set(entry.lines.map((l) => l.sku.toLowerCase())).size !== entry.lines.length
      )
        throw new BadRequestError("Use a physical product with unique SKUs and positive prices.");
      const [parent] = await db
        .select()
        .from(integrationProductMappings)
        .where(
          and(
            eq(integrationProductMappings.integrationId, integrationId),
            eq(integrationProductMappings.ezProductId, entry.productId),
          ),
        );
      const links = await db
        .select()
        .from(integrationVariantMappings)
        .where(
          and(
            eq(integrationVariantMappings.integrationId, integrationId),
            inArray(
              integrationVariantMappings.ezVariantId,
              entry.lines.map((l) => l.variantId),
            ),
          ),
        );
      const createOrRecover = async (path: string, sku: string, payload: object, marker: string) => {
        type Remote = { id: number; sku: string; meta_data?: { key: string; value: string }[] };
        const remote = await client.request<Remote[]>(
          "GET",
          path + "?sku=" + encodeURIComponent(sku) + "&status=any",
        );
        const key = "_ezpos_source",
          value = businessId + ":" + integrationId + ":" + marker;
        if (
          !Array.isArray(remote) ||
          remote.length > 1 ||
          (remote.length === 1 &&
            (remote[0]?.sku !== sku ||
              !remote[0].meta_data?.some((m) => m.key === key && m.value === value)))
        )
          throw new BadRequestError(
            "SKU already in use or ambiguous in WooCommerce. Review the existing listing before retrying.",
          );
        let category: number | undefined;
        if (!remote.length && path === "/products" && integration.categories && entry.categoryId) {
          category = categoryIds.get(entry.categoryId) ?? await exportCategory(client,businessId,entry.categoryId);
          if (category) categoryIds.set(entry.categoryId, category);
        }
        const item =
          remote[0] ??
          (await client.request<Remote>("POST", path, { ...payload, ...(category ? {categories:[{id:category}]} : {}), sku, meta_data: [{ key, value }] }));
        if (!Number.isSafeInteger(item.id) || item.id < 1 || item.sku !== sku)
          throw new BadRequestError("Verify the remote SKU and ID before retrying.");
        return item;
      };
      const availableByVariant = new Map(entry.lines.map((l) => [l.variantId, l.available]));
      const { product: wcProduct, variations } = mapProductToWc(
        {
          id: entry.productId,
          name: entry.name,
          description: entry.description,
          hasVariants: entry.hasVariants,
          images: entry.imageUrl ? [entry.imageUrl] : [],
          variants: entry.lines.map((l) => ({
            id: l.variantId,
            sku: l.sku,
            price: l.price,
            isDefault: l.isDefault,
            availability: l.available,
          })),
        },
        availableByVariant,
      );

      const variable = variations.length > 0;
      if (parent && (!variable || links.some((l) => !l.externalVariationId)))
        throw new BadRequestError("Review the linked parent type before changing options.");
      const sku = variable ? "ezpos-" + businessId + "-" + entry.productId : entry.lines[0]!.sku;
      const created = parent
        ? { id: Number(parent.externalProductId) }
        : await createOrRecover(
            "/products",
            sku,
            {
              ...wcProduct,
              ...(variable
                ? {
                    attributes: [
                      {
                        name: "SKU",
                        visible: true,
                        variation: true,
                        options: entry.lines.map((l) => l.sku),
                      },
                    ],
                  }
                : {}),
            },
            "product:" + entry.productId,
          );
      if (!parent)
        await db.insert(integrationProductMappings).values({
          businessId,
          integrationId,
          ezProductId: entry.productId,
          externalProductId: String(created.id),
          lastPushedAt: new Date(),
        });
      if (!variable)
        await db.insert(integrationVariantMappings).values({
          businessId,
          integrationId,
          ezVariantId: entry.lines[0]!.variantId,
          externalProductId: String(created.id),
          lastPushedAt: new Date(),
        });
      for (const variation of variations) {
        const line = entry.lines.find((l) => l.sku === variation.sku)!;
        if (links.some((link) => link.ezVariantId === line.variantId)) continue;
        const { type: _, name: ignored, ...payload } = variation.payload;
        const child = await createOrRecover(
          "/products/" + created.id + "/variations",
          line.sku,
          { ...payload, attributes: [{ name: "SKU", option: line.sku }] },
          "variant:" + line.variantId,
        );
        await db.insert(integrationVariantMappings).values({
          businessId,
          integrationId,
          ezVariantId: line.variantId,
          externalProductId: String(created.id),
          externalVariationId: String(child.id),
          lastPushedAt: new Date(),
        });
      }
      await finish("linked");
      pushed += 1;
      await logSync(integrationId, businessId, {
        jobType: "product_push",
        direction: "push",
        entityType: "product",
        entityId: entry.productId,
        status: "success",
        payload: { externalProductId: created.id },
      });
    } catch (err) {
      await finish("review");
      if (err instanceof SyncStopped) throw err;
      await logSync(integrationId, businessId, {
        jobType: "product_push",
        direction: "push",
        entityType: "product",
        entityId: entry.productId,
        status: "error",
        message: syncFailure(err),
      });
      incomplete++;
    }
  }
  if (incomplete)
    throw new ConflictError(
      incomplete + " products need review. Check activity and retry the remaining items.",
    );
  return pushed + updatedPrices;
}

/** Export profiles only for an explicitly approved connection. */
export async function pushCustomerUpdates(integrationId: number): Promise<number> {
  const [integration] = await db
    .select({
      businessId: integrations.businessId,
      customerSyncEnabled: customerExportApproved,
      customerSyncedAt: integrations.customerSyncedAt,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
  if (!integration) throw new NotFoundError("Integration not found.");
  if (!integration.customerSyncEnabled) return 0;
  const businessId = integration.businessId;

  const entitlements = await getEntitlements(businessId);
  if (
    computeSubscriptionState(entitlements.subscription).accessMode !== "full" ||
    !planHasFeature(entitlements, "woocommerceIntegration")
  ) {
    await logSync(integrationId, businessId, {
      jobType: "customer_push",
      direction: "push",
      status: "error",
      message: "Plan no longer includes WooCommerce integration — sync paused.",
    });
    return 0;
  }

  const client = await clientFor(integrationId, "customer");

  const watermark = integration.customerSyncedAt ?? new Date(0);
  const scanStarted = new Date();
  let cursor = 0;
  let pushed = 0;
  // Bound the scan and page by unique ID (including tied timestamps).
  // Only advance the watermark after every approved upsert succeeded.
  for (;;) {
    const batch = await db
      .select({
        id: customers.id,
        name: customers.name,
        phone: customers.phone,
        email: customers.email,
      })
      .from(customers)
      .where(
        and(
          eq(customers.businessId, businessId),
          isNotNull(customers.email),
          sql`${customers.id} > ${cursor} AND ${customers.updatedAt} > ${watermark.toISOString()}
          AND ${customers.updatedAt} <= ${scanStarted.toISOString()}`,
        ),
      )
      .orderBy(asc(customers.id))
      .limit(50);
    for (const customer of batch) {
      cursor = customer.id;
      if (!customer.email) continue;
      const [firstName, ...rest] = customer.name.split(" ");
      try {
        await client.upsertCustomerByEmail({
          email: customer.email,
          firstName: firstName || "Customer",
          lastName: rest.join(" "),
          phone: customer.phone,
        });
        pushed += 1;
      } catch (err) {
        if (err instanceof SyncStopped) throw err;
        await logSync(integrationId, businessId, {
          jobType: "customer_push",
          direction: "push",
          status: "error",
          message: "Customer " + customer.id + ": " + syncFailure(err),
        });
        throw new ConflictError("Customer sync incomplete. Check the store before retrying.");
      }
    }
    if (batch.length < 50) break;
  }
  await db
    .update(integrations)
    .set({ customerSyncedAt: scanStarted })
    .where(
      and(
        eq(integrations.id, integrationId),
        eq(integrations.status, "connected"),
        customerExportApproved,
      ),
    );
  if (pushed)
    await logSync(integrationId, businessId, {
      jobType: "customer_push",
      direction: "push",
      status: "success",
      message: "Pushed " + pushed + " customer(s)",
    });
  return pushed;
}

export async function pushStockLevels(integrationId: number): Promise<number> {
  const [integration] = await db
    .select({
      businessId: integrations.businessId,
      locationId: integrations.locationId,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
  if (!integration) throw new NotFoundError("Integration not found.");
  const businessId = integration.businessId;
  // Entitlement expiry: skip silently (logged) — historical data and the
  // billing portal stay reachable, only outbound sync pauses.
  const entitlements = await getEntitlements(businessId);
  if (
    computeSubscriptionState(entitlements.subscription).accessMode !== "full" ||
    !planHasFeature(entitlements, "woocommerceIntegration")
  ) {
    await logSync(integrationId, businessId, {
      jobType: "entitlement",
      direction: "push",
      status: "error",
      message: "Plan no longer includes WooCommerce integration — sync paused.",
    });
    return 0;
  }
  const client = await clientFor(integrationId);
  const locationId =
    integration.locationId ??
    (
      await db
        .select({ id: locations.id })
        .from(locations)
        .where(and(eq(locations.businessId, businessId), eq(locations.isDefault, true)))
        .limit(1)
    )[0]?.id;
  if (!locationId) return 0;

  await checkExportLinks(businessId, integrationId);
  let pushedCount = 0;
  let incomplete = false;
  let cursor = 0;
  for (;;) {
    const mapped = await db
      .select({
        id: integrationVariantMappings.id,
        variantId: integrationVariantMappings.ezVariantId,
        externalProductId: integrationProductMappings.externalProductId,
        externalVariationId: integrationVariantMappings.externalVariationId,
      })
      .from(integrationVariantMappings)
      .leftJoin(
        productVariants,
        and(
          eq(productVariants.id, integrationVariantMappings.ezVariantId),
          eq(productVariants.businessId, businessId),
        ),
      )
      .leftJoin(
        integrationProductMappings,
        and(
          eq(integrationProductMappings.integrationId, integrationId),
          eq(integrationProductMappings.businessId, businessId),
          eq(integrationProductMappings.ezProductId, productVariants.productId),
        ),
      )
      .where(
        and(
          eq(integrationVariantMappings.integrationId, integrationId),
          eq(integrationVariantMappings.businessId, businessId),
          gt(integrationVariantMappings.id, cursor),
        ),
      )
      .orderBy(asc(integrationVariantMappings.id))
      .limit(500);
    if (!mapped.length) break;
    const availability = await getOnlineAvailability(
      businessId,
      locationId,
      integrationId,
      mapped.map((row) => row.variantId),
    );
    for (const row of mapped) {
      cursor = row.id;
      const available = availability.get(row.variantId) ?? 0;
      try {
        if (!row.externalProductId) throw new BadRequestError("Missing WooCommerce parent link.");
        if (row.externalVariationId) {
          await client.updateVariationStock(row.externalProductId, row.externalVariationId, available);
        } else {
          await client.updateProductStock(row.externalProductId, available);
        }
        pushedCount++;
      } catch (err) {
        if (err instanceof SyncStopped) throw err;
        incomplete = true;
        await logSync(integrationId, businessId, {
          jobType: "stock_push",
          direction: "push",
          entityType: "variant",
          entityId: row.variantId,
          status: "error",
          message: syncFailure(err),
        });
      }
    }
    if (mapped.length < 500) break;
  }
  if (incomplete) throw new ConflictError("Stock sync incomplete. Review the synchronization log.");
  if (pushedCount > 0) {
    await db
      .update(integrations)
      .set({ lastSyncAt: new Date() })
      .where(and(eq(integrations.id, integrationId), eq(integrations.status, "connected")));
  }
  return pushedCount;
}

// ---------------------------------------------------------------------------
// Sync job queue (scheduler-driven)
// ---------------------------------------------------------------------------

export async function processSyncJobs(
  now: Date = new Date(),
  group: "orders" | "exports" | "nightly" | "all" = "all",onlySite?:number,
): Promise<{
  processed: number;
  failed: number;
}> {
  // A crash between receiving an order and linking its sale leaves a recoverable reference.
  if (group === "orders"||group==="all")
    await db.execute(sql`INSERT INTO integration_sync_jobs (business_id,integration_id,job_type,payload,source_key)
   SELECT i.business_id,i.id,'order_webhook_retry',jsonb_build_object('wcOrderId',r.external_id),'order_webhook_retry:'||r.external_id
   FROM channel_remote_orders r JOIN integrations i ON i.id=r.integration_id
   WHERE i.status='connected' AND r.status='processing' AND r.updated_at<now()-interval '5 minutes'
     AND (${onlySite ?? null}::int IS NULL OR i.id=${onlySite ?? null})
     AND NOT EXISTS (SELECT 1 FROM integration_sync_jobs active WHERE active.integration_id=i.id
       AND active.source_key='order_webhook_retry:'||r.external_id AND (active.status IN ('queued','running') OR (active.status='dead' AND active.updated_at>=r.updated_at)))
   ORDER BY r.updated_at LIMIT 100 ON CONFLICT DO NOTHING`);
  // Round-robin due sites and atomically lease one job at a time. A crash
  // leaves a recoverable lease. Uncertain refunds always require review.
  const lane =
    group === "all"
      ? sql`true`
      : group==="nightly"?sql`job_type='nightly_check'`: group === "orders"
        ? sql`job_type IN ('order_reconcile','order_webhook_retry','refund_sync')`
        : sql`job_type NOT IN ('nightly_check','order_reconcile','order_webhook_retry','refund_sync')`;
  const due = await db.execute<{ id: number }>(sql`SELECT id FROM (
    SELECT id,next_attempt_at,row_number() OVER(PARTITION BY integration_id ORDER BY next_attempt_at,id) AS rank
    FROM integration_sync_jobs WHERE (${onlySite??null}::int IS NULL OR integration_id=${onlySite??null}) AND ${lane} AND ((status='queued' AND next_attempt_at<=${now.toISOString()})
       OR (status='running' AND coalesce(lease_until,updated_at+interval '5 minutes')<now())
    )) ranked ORDER BY rank,next_attempt_at,id LIMIT 40`);

  let processed = 0;
  let failed = 0;
  for (const candidate of due.rows) {
    const token = randomUUID();
    const [job] = await db
      .update(integrationSyncJobs)
      .set({
        status: "running",
        leaseId: token,
        leaseUntil: sql`now()+interval '2 minutes'`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(integrationSyncJobs.id, candidate.id),
          sql`((status='queued' AND next_attempt_at<=${now.toISOString()})
        OR (status='running' AND coalesce(lease_until,updated_at+interval '5 minutes')<now() AND job_type<>'refund_sync'))`,
        ),
      )
      .returning();
    if (!job) {
      await db.execute(sql`UPDATE integration_sync_jobs SET status='dead',updated_at=now(),lease_id=NULL,lease_until=NULL,
        "lastError"='Check remote refund before replay'
        WHERE id=${candidate.id} AND status='running' AND job_type='refund_sync' AND coalesce(lease_until,updated_at+interval '5 minutes')<now()`);
      continue;
    }
    const owns = and(
      eq(integrationSyncJobs.id, job.id),
      eq(integrationSyncJobs.status, "running"),
      eq(integrationSyncJobs.leaseId, token),
    );
    const heartbeat = setInterval(() => {
      void db
        .update(integrationSyncJobs)
        .set({ leaseUntil: sql`now()+interval '2 minutes'` })
        .where(owns)
        .catch(() => {});
    }, 30000);
    try {
      const [active] = await db
        .select({ status: integrations.status,platform:integrations.platform })
        .from(integrations)
        .where(and(eq(integrations.id, job.integrationId), eq(integrations.businessId, job.businessId)));
      if (!active || active.status === "disconnected") throw new SyncStopped();
      if (active.status !== "connected") {
        await db
          .update(integrationSyncJobs)
          .set({
            status: "queued",
            nextAttemptAt: new Date(now.getTime() + 300_000),
            updatedAt: new Date(),
          })
          .where(owns);
        continue;
      }
      if (
        ["stock_push", "customer_push", "price_push"].includes(job.jobType) &&
        job.policyVersion != null
      ) {
        const version = (await readPolicy(db, job.businessId, job.integrationId))?.revision ?? 0;
        if (version !== job.policyVersion) throw new SyncStopped();
      }
      if (job.jobType === "product_push") {
        // Old automatic exports have no recorded approval. Never turn a
        // single-item retry into a full catalog export.
        throw new SyncStopped();
      } else if (job.jobType === "stock_push") {
        await pushStockLevels(job.integrationId);
      } else if (job.jobType === "customer_push") {
        await pushCustomerUpdates(job.integrationId);
      } else if (job.jobType === "price_push") {
        const [current] = await db
          .select()
          .from(integrations)
          .where(eq(integrations.id, job.integrationId));
        if (!current?.locationId || current.syncPolicy?.mappedPrices !== "approved")
          throw new SyncStopped();
        await pushMappedListPrices(
          await clientFor(job.integrationId),
          job.businessId,
          job.integrationId,
          current.locationId,
        );
      } else if (job.jobType === "refund_sync") {
        const saleId = Number(job.payload?.saleId);
        const refundedTotal = Number(job.payload?.refundedTotal ?? 0);
        const orderTotal = job.payload?.orderTotal ? Number(job.payload.orderTotal) : null;
        await pushRefundToWoocommerce(job.businessId, saleId, refundedTotal, orderTotal, true);
      }else if(job.jobType==="nightly_check"){
        const runId=Number(job.payload?.runId);
        if(!Number.isSafeInteger(runId)||runId<=0)throw new BadRequestError("Invalid reconciliation run.");
        const run=await db.execute(sql`UPDATE channel_reconciliation_runs SET status='running',started_at=now()
          WHERE id=${runId} AND integration_id=${job.integrationId} AND business_id=${job.businessId} AND completed_at IS NULL RETURNING id`);
        if(run.rowCount){
          const client=active.platform==="woocommerce"?await clientFor(job.integrationId,"order"):undefined;
          const report=await nightlyReport(job.businessId,job.integrationId,client);
          const saved=await db.execute(sql`UPDATE channel_reconciliation_runs SET completed_at=now(),status=${report.issues?"review":"passed"},summary=${JSON.stringify(report)}::jsonb
             WHERE id=${runId} AND completed_at IS NULL AND EXISTS(SELECT 1 FROM integration_sync_jobs WHERE id=${job.id} AND lease_id=${token} AND status='running') RETURNING id`);
          if(!saved.rowCount)throw new SyncStopped();
          const message="Nightly check #"+runId+" for store #"+job.integrationId+" found "+report.issues+" issues.";
          await logSync(job.integrationId,job.businessId,{jobType:"nightly_check",direction:"pull",status:report.issues?"error":"success",message,payload:report});
          if(report.issues)await notifyIntegrationFailure(job.businessId,message).catch(()=>undefined);
        }
      } else if (job.jobType === "order_reconcile") {
        await reconcileWooOrders(job.integrationId);
      } else if (job.jobType === "order_webhook_retry") {
        // A failed order webhook is recovered from the STORE itself and
        // re-run through the same processing core as the live webhook —
        // idempotency (external mapping + terminal-state skip) makes a
        // replay safe.
        const wcOrderId = job.payload?.wcOrderId as string | number | undefined;
        if (wcOrderId === undefined || wcOrderId === null) {
          throw new Error("Retry job is missing wcOrderId.");
        }
        const [integration] = await db
          .select({
            id: integrations.id,
            businessId: integrations.businessId,
            webhookSecret: integrations.webhookSecret,
            status: integrations.status,
            locationId: integrations.locationId,
          })
          .from(integrations)
          .where(eq(integrations.id, job.integrationId));
        if (!integration) {
          throw new Error("Integration no longer exists.");
        }
        if (integration.status !== "connected") {
          throw new Error("Integration is not connected.");
        }
        const client = await clientFor(job.integrationId, "order");
        const order = (await client.getOrder(wcOrderId)) as WcOrderPayload;
        if (String(order.id) !== String(wcOrderId)) throw new ConflictError("Order reference mismatch.");
        const outcome = await receiveOrder(integration, order);
        if (outcome.action === "failed") throw new ConflictError("Order needs review.");
        await logSync(job.integrationId, job.businessId, {
          jobType: "order_webhook_retry",
          direction: "webhook",
          ...(outcome.saleId ? { entityType: "sale" as const } : {}),
          entityId: outcome.saleId ?? null,
          status: "success",
          message: `Retry for order ${String(wcOrderId)}: ${outcome.action}.`,
        });
      } else throw new BadRequestError("Unsupported integration task.");
      await db
        .update(integrationSyncJobs)
        .set({ status: "succeeded", updatedAt: new Date() })
        .where(owns);
      processed += 1;
    } catch (err) {
      const attempts = job.attempts + 1;
      const dead =
        attempts >= Math.min(job.maxAttempts, 5) ||
        err instanceof BadRequestError ||
        (err instanceof WoocommerceApiError && [400, 401, 403, 404, 422].includes(err.status));
      const backoffMinutes = Math.min(60, 2 ** attempts);
      await db
        .update(integrationSyncJobs)
        .set({
          status: err instanceof SyncStopped ? "cancelled" : dead ? "dead" : "queued",
          attempts,
          lastError: syncFailure(err).slice(0, 1000),
          nextAttemptAt: new Date(
            now.getTime() + backoffMinutes * 60_000 + Math.floor(Math.random() * 5000),
          ),
          updatedAt: new Date(),
        })
        .where(owns);
      if(job.jobType==="nightly_check"){
        await db.execute(sql`UPDATE channel_reconciliation_runs SET status=${err instanceof SyncStopped?"cancelled":dead?"failed":"retrying"}
          WHERE id=${Number(job.payload?.runId)||0} AND integration_id=${job.integrationId} AND completed_at IS NULL AND EXISTS
          (SELECT 1 FROM integration_sync_jobs WHERE id=${job.id} AND lease_id=${token})`);
        if(dead)await notifyIntegrationFailure(job.businessId,"Nightly check failed for store #"+job.integrationId+". Check credentials and sync activity.").catch(()=>undefined);
      }
      failed += 1;
      await logSync(job.integrationId, job.businessId, {
        jobType: job.jobType,
        direction: job.jobType==="order_reconcile"||job.jobType==="nightly_check"?"pull":"push",
        status: "error",
        message: `Job attempt ${attempts}: ${syncFailure(err)}`,
      });
    } finally {
      clearInterval(heartbeat);
    }
  }
  return { processed, failed };
}

// ---------------------------------------------------------------------------
// WooCommerce webhook ingestion (order.created/updated)
// ---------------------------------------------------------------------------

export async function processOrderWebhookByToken(
  token: string,
  rawBody: string,
  signature: string | undefined,
): Promise<WebhookOutcome> {
  if (!token) return { action: "ignored", message: "Missing webhook token." };
  const [integration] = await db
    .select({ id: integrations.id })
    .from(integrations)
    .where(
      or(
        eq(integrations.webhookToken, token),
        and(sql`${integrations.webhookToken} IS NULL`, eq(integrations.webhookSecret, token)),
      ),
    )
    .limit(1);
  if (!integration) {
    return { action: "ignored", message: "Unknown webhook token." };
  }
  return processOrderWebhook(integration.id, rawBody, signature);
}

export function verifyWebhookSignature(rawBody: string, secret: string, signature: string): boolean {
  const expected = createHmac("sha256", secret).update(rawBody).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  // O3-003: timing-safe compare (Buffer.equals short-circuits — the comms
  // verifier already models the correct timingSafeEqual pattern).
  return a.length === b.length && timingSafeEqual(a, b);
}

interface WcOrderPayload {
  id: number;
  date_modified_gmt?: string;
  refunds?: { id: number; total: string }[];
  customer_id?: number;
  number?: string;
  status: string;
  currency?: string;
  total?: string;
  total_tax?: string;
  shipping_total?: string;
  line_items?: {
    product_id?: number;
    variation_id?: number;
    quantity: number;
    subtotal?: string;
    total?: string;
    total_tax?: string;
  }[];
  billing?: { first_name?: string; last_name?: string; email?: string; phone?: string };
  shipping?: { address_1?: string; city?: string };
  payment_method?: string;
  payment_method_title?: string;
}

export function readWooCommerceAmounts(order: WcOrderPayload) {
  // Older/import fixtures can lack a monetary snapshot. A webhook with
  // amounts must preserve them instead of resolving a current price list.
  if (order.total === undefined) {
    if (order.currency !== undefined && order.currency !== "BDT")
      throw new BadRequestError("WooCommerce order currency must be BDT.");
    if (
      order.total_tax !== undefined || order.shipping_total !== undefined ||
      order.line_items?.some(line => line.total !== undefined || line.subtotal !== undefined || line.total_tax !== undefined)
    ) throw new BadRequestError("WooCommerce order amounts are incomplete. Review the remote order.");
    return undefined;
  }
  const amount = (value: string | undefined) => {
    if (typeof value !== "string" || !/^\d{1,8}(\.\d{1,2})?$/.test(value)) {
      throw new BadRequestError("WooCommerce sent an invalid order amount.");
    }
    return Number(value);
  };
  if (order.currency !== "BDT") throw new BadRequestError("WooCommerce order currency must be BDT.");
  const lines = (order.line_items ?? []).map((line) => ({
    subtotal: amount(line.subtotal),
    net: amount(line.total),
    vat: amount(line.total_tax),
  }));
  const total = amount(order.total);
  const vat = amount(order.total_tax);
  const deliveryFee = amount(order.shipping_total);
  if (
    lines.some((line) => line.subtotal < line.net) ||
    Math.round((lines.reduce((sum, line) => sum + line.net, 0) + vat + deliveryFee) * 100) !==
      Math.round(total * 100)
  ) {
    throw new BadRequestError("WooCommerce order amounts require reconciliation before import.");
  }
  return { lines, total, vat, deliveryFee };
}

// Woo permits edits after a reservation. A status notification must never
// silently accept different quantities or a new total on the original sale.
export function wooOrderChanged(
  order: WcOrderPayload,
  total: number | null,
  lines: {product: string | null; variation: string | null; quantity: number}[],
) {
  if (order.currency !== undefined && order.currency !== "BDT") return true;
  if (order.total !== undefined && !matchesWooAmount(order.total, total)) return true;
  return order.line_items !== undefined && !matchesWooLines(order.line_items, lines);
}

interface WebhookOutcome {
  action: "created" | "cancelled" | "ignored" | "failed";
  saleId?: number;
  message?: string;
}

interface WcIntegrationRow {
  id: number;
  businessId: number;
  webhookSecret: string | null;
  status: string;
  locationId: number | null;
}

interface WcOrderMapping {
  id: number;
  saleId: number;
  statusVersion: number;
}

/**
 * Create or cancel orders without inferring a payment from status.
 * Shared by the live webhook
 * (signature-verified) and the order_webhook_retry job (order re-fetched
 * from the store), so a missed webhook is never silently lost.
 */
async function processWcOrder(
  integration: WcIntegrationRow,
  order: WcOrderPayload,
  mapping: WcOrderMapping | undefined,
  wcStatus: string,
): Promise<WebhookOutcome> {
  const businessId = integration.businessId;
  const integrationId = integration.id;
  // The remote receipt can be reclaimed after a worker timeout. A stale
  // worker cannot apply an older payload after another worker has taken over.
  const requireReceipt=async(tx:Parameters<Parameters<typeof db.transaction>[0]>[0])=>{
    const digest=createHash("sha256").update(JSON.stringify(order)).digest("hex");
    const current=await tx.execute(sql`SELECT r.external_id FROM integrations i JOIN channel_remote_orders r
     ON r.integration_id=i.id WHERE i.id=${integrationId} AND i.business_id=${businessId}
     AND i.status='connected' AND i.webhook_secret IS NOT DISTINCT FROM ${integration.webhookSecret}
     AND r.external_id=${String(order.id)} AND r.status='processing' AND r.fingerprint=${digest}
     FOR SHARE OF i,r`);
    if(!current.rowCount)throw new SyncStopped();
  };
  const needsReview = wcStatus === "processing" || wcStatus === "completed";
  const reviewPayment = (saleId: number) =>
    logSync(integrationId, businessId, {
      jobType: "payment_review",
      direction: "webhook",
      entityType: "sale",
      entityId: saleId,
      status: "error",
      message:
        "Woo order " +
        order.id +
        " payment unverified. Check the gateway or COD collection before recording payment.",
    });
  const review = async (reason: string): Promise<WebhookOutcome> => {
    const message = "Woo order " + order.id + ": " + reason;
    await logSync(integrationId, businessId, {
      jobType: "order_review", direction: "webhook", status: "error", message,
    });
    return {action:"ignored",message};
  };
  if (!knownWooStatus(wcStatus))
    return review("Review the custom store status before importing.");
  if (!mapping && ["cancelled", "failed", "refunded"].includes(wcStatus)) {
    const message =
      "First received " + wcStatus + " for Woo order " + order.id + ". Review without reserving stock.";
    await logSync(integrationId, businessId, {
      jobType: "order_review",
      direction: "webhook",
      status: "error",
      message,
    });
    return { action: "ignored", message };
  }
  if (!mapping) {
    if (integrationPaused("ORDERS", businessId)) {
      throw new ConflictError("New Woo orders are paused. Reconcile the remote order before resuming.");
    }
    // Create the ezPos order from mapped line items.
    const lines: { variantId: number; quantity: number }[] = [];
    for (const item of order.line_items ?? []) {
      const externalId = String(item.variation_id || item.product_id || "");
      // Variation mapping first (variable products), then the product
      // mapping's default variant (simple products).
      const variantLinks = await db
        .select({ ezVariantId: integrationVariantMappings.ezVariantId })
        .from(integrationVariantMappings)
        .where(
          and(
            eq(integrationVariantMappings.integrationId, integrationId),
            eq(integrationVariantMappings.businessId, businessId),
            item.variation_id
              ? and(
                  eq(integrationVariantMappings.externalVariationId, externalId),
                  eq(integrationVariantMappings.externalProductId, String(item.product_id)),
                )
              : and(
                  eq(integrationVariantMappings.externalProductId, externalId),
                  sql`${integrationVariantMappings.externalVariationId} IS NULL`,
                ),
          ),
        )
        .limit(2);
      if (variantLinks.length > 1) return review("Multiple variants have the same WooCommerce link.");
      const [variantMapping] = variantLinks;
      if (variantMapping) {
        lines.push({
          variantId: variantMapping.ezVariantId,
          quantity: item.quantity,
        });
        continue;
      }
      if (item.variation_id) throw new BadRequestError("Review missing variation mapping.");
      const productLinks = await db
        .select({ ezProductId: integrationProductMappings.ezProductId, variable: products.hasVariants })
        .from(integrationProductMappings)
        .innerJoin(products,and(eq(products.id,integrationProductMappings.ezProductId),eq(products.businessId,businessId)))
        .where(
          and(
            eq(integrationProductMappings.integrationId, integrationId),
            eq(integrationProductMappings.externalProductId, externalId),
            eq(integrationProductMappings.businessId, businessId),
          ),
        )
        .limit(2);
      const [productMapping] = productLinks;
      if (productLinks.length > 1 || productMapping?.variable)
        return review("Select the exact product and variation before importing.");
      if (!productMapping) {
        throw new Error(
          `No ezPos mapping for WooCommerce item ${externalId} — run a product sync first.`,
        );
      }
      const candidates = await db
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(
          and(
            eq(productVariants.productId, productMapping.ezProductId),
            eq(productVariants.businessId, businessId),
            eq(productVariants.status, "active"),
          ),
        )
        .orderBy(sql`${productVariants.isDefault} DESC, ${productVariants.id} ASC`)
        .limit(2);
      if (candidates.length > 1) return review("Select the exact variation before importing.");
      const [defaultVariant] = candidates;
      if (!defaultVariant) {
        throw new Error(`Mapped product ${productMapping.ezProductId} has no active variant.`);
      }
      lines.push({
        variantId: defaultVariant.id,
        quantity: item.quantity,
      });
    }
    if (lines.length === 0) {
      throw new BadRequestError("Webhook order has no line items.");
    }

    const name =
      [order.billing?.first_name, order.billing?.last_name].filter(Boolean).join(" ").trim() ||
      "WooCommerce customer";

    const created=await db.transaction(async tx=>{
    const sale = await createOnlineOrder({
      onlineAccess: { kind: "woocommerceIntegration" },
      businessId,
      channel: "woocommerce",
      integrationId,
      externalOrderId: String(order.id),
      externalCustomerId:
        typeof order.customer_id === "number" &&
        Number.isSafeInteger(order.customer_id) &&
        order.customer_id > 0
          ? String(order.customer_id)
          : null,
      externalOrderNumber: order.number ?? null,
      locationId: integration.locationId,
      customer: {
        name,
        phone: order.billing?.phone ?? null,
        email: order.billing?.email ?? null,
        address: [order.shipping?.address_1, order.shipping?.city].filter(Boolean).join(", ") || null,
      },
      lines,
      externalPricing: readWooCommerceAmounts(order),
      idempotencyKey: `wc:${integrationId}:${order.id}`,
      paymentMethod: order.payment_method_title ?? order.payment_method ?? null,
      note: `WooCommerce order ${order.number ?? order.id} (${wcStatus})`,
    },tx);
    await requireReceipt(tx);
    await tx.insert(integrationOrderMappings).values({
      businessId,
      integrationId,
      saleId: sale.saleId,
      externalOrderId: String(order.id),
      externalOrderNumber: order.number ?? null,
      statusVersion: 1,
      lastWebhookAt: new Date(),
    });
    return sale;
    });
    await logSync(integrationId, businessId, {
      jobType: "order_webhook",
      direction: "webhook",
      entityType: "sale",
      entityId: created.saleId,
      status: "success",
      message: `Order ${order.id} (${wcStatus}) created.`,
    });

    if (needsReview) await reviewPayment(created.saleId);
    return { action: "created", saleId: created.saleId };
  }

  // Existing order → status transition.
  const saleId = mapping.saleId;
  if (wcStatus === "cancelled" || wcStatus === "failed" || wcStatus === "refunded") {
    await db.transaction(async tx=>{
    await requireReceipt(tx);
    await cancelOnlineOrderInTx(tx,businessId,saleId,`WooCommerce ${wcStatus}`,{actorType:"integration",actorLabel:"WooCommerce"});
    await tx
      .update(integrationOrderMappings)
      .set({
        statusVersion: mapping.statusVersion + 1,
        lastWebhookAt: new Date(),
      })
      .where(eq(integrationOrderMappings.id, mapping.id));
    });
    publishRealtime(businessId,null,{kind:"order.updated",saleId});
    await logSync(integrationId, businessId, {
      jobType: "order_webhook",
      direction: "webhook",
      entityType: "sale",
      entityId: saleId,
      status: "success",
      message: `Order ${order.id} ${wcStatus}.`,
    });
    return { action: "cancelled", saleId };
  }
  if (needsReview) await reviewPayment(saleId);
  return { action: "ignored", saleId, message: `Status ${wcStatus} needs no change.` };
}

export async function processOrderWebhook(
  integrationId: number,
  rawBody: string,
  signature: string | undefined,
): Promise<WebhookOutcome> {
  const [integration] = await db
    .select({
      id: integrations.id,
      businessId: integrations.businessId,
      webhookSecret: integrations.webhookSecret,
      status: integrations.status,
      locationId: integrations.locationId,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
  if (!integration || !integration.webhookSecret) {
    return { action: "ignored", message: "Unknown integration." };
  }
  // Woo may probe the URL with an unsigned form. Acknowledge without granting access.
  const ping = /^webhook_id=[0-9]+$/.test(rawBody);
  if (ping && !signature) return { action: "ignored", message: "Probe received." };
  if (!signature || !verifyWebhookSignature(rawBody, integration.webhookSecret, signature)) {
    return { action: "ignored", message: "Invalid webhook signature." };
  }
  const verify = async () =>
    db
      .update(integrations)
      .set({ verifiedAt: new Date() })
      .where(
        and(
          eq(integrations.id, integrationId),
          eq(integrations.webhookSecret, integration.webhookSecret!),
          sql`verified_at IS NULL`,
        ),
      );
  if (ping) {
    await verify();
    return { action: "ignored", message: "Delivery verified." };
  }
  if (integration.status !== "connected") {
    return { action: "ignored", message: "Integration is not connected." };
  }

  const order = JSON.parse(rawBody) as WcOrderPayload;
  if (
    !Number.isSafeInteger(order.id) ||
    order.id < 1 ||
    typeof order.status !== "string" ||
    !/^[a-z_-]{1,40}$/i.test(order.status)
  ) {
    throw new BadRequestError("Invalid WooCommerce order.");
  }
  await verify();
  return receiveOrder(integration, order);
}

async function receiveOrder(
  integration: WcIntegrationRow,
  order: WcOrderPayload,
): Promise<WebhookOutcome> {
  const integrationId = integration.id,
    businessId = integration.businessId;
  if (
    !Number.isSafeInteger(order.id) ||
    order.id <= 0 ||
    typeof order.status !== "string" ||
    !/^[a-z_-]{1,40}$/i.test(order.status)
  )
    throw new BadRequestError("Invalid order.");
  // Block checkout creates a provisional order before the buyer submits.
  if (isWooDraft(order.status))
    return {action:"ignored", message:"Draft checkout."};
  const stamp = order.date_modified_gmt?.replace(/Z$/, "");
  if(stamp&&!Number.isFinite(Date.parse(stamp+"Z")))throw new BadRequestError("Invalid WooCommerce modification timestamp.");
  const modified = stamp ? new Date(stamp + "Z").toISOString() : null;
  const fingerprint = createHash("sha256").update(JSON.stringify(order)).digest("hex");
  const receipt =
    await db.execute(sql`INSERT INTO channel_remote_orders AS old (integration_id,external_id,modified_at,fingerprint,status)
    SELECT id,${String(order.id)},${modified}::timestamptz,${fingerprint},'processing' FROM integrations
    WHERE id=${integrationId} AND status='connected' AND webhook_secret IS NOT DISTINCT FROM ${integration.webhookSecret}
    ON CONFLICT(integration_id,external_id) DO UPDATE SET status='processing',reason=NULL,
    fingerprint=excluded.fingerprint,modified_at=excluded.modified_at,updated_at=now()
    WHERE (old.modified_at IS NULL OR old.modified_at<=excluded.modified_at)
      AND (old.fingerprint<>excluded.fingerprint OR old.status IN ('processing','failed'))
      AND (old.status<>'processing' OR old.updated_at<now()-interval '5 minutes')
    RETURNING external_id`);
  if (!receipt.rowCount) {
    const busy = await db.execute(
      sql`SELECT 1 FROM channel_remote_orders WHERE integration_id=${integrationId} AND external_id=${String(order.id)} AND status='processing'`,
    );
    if (busy.rowCount) throw new ConflictError("Another update is being processed. Retry shortly.");
    return { action: "ignored", message: "Earlier or duplicate update." };
  }
  let result: WebhookOutcome;
  const wcStatus = order.status.toLowerCase();
  try {
    result = await applyOrder(integration, order, wcStatus);
    if (order.refunds?.length)
      await logSync(integrationId, businessId, {
        jobType: "refund_review",
        direction: "webhook",
        status: "error",
        message:
          "Woo order " +
          order.id +
          " has refund entries. Compare the gateway, local refunds and returned units.",
      });
  } catch (err) {
    await enqueueJob(businessId, integrationId, "order_webhook_retry", {
      wcOrderId: order.id,
      wcStatus,
    });
    await logSync(integrationId, businessId, {
      jobType: "order_webhook",
      direction: "webhook",
      status: "error",
      message: "Order " + order.id + ": " + syncFailure(err),
    });
    result = { action: "failed", message: syncFailure(err) };
  }
  const state =
    result.action === "failed"
      ? "failed"
      : !result.saleId || order.refunds?.length
        ? "review"
        : "linked";
  await db.execute(sql`UPDATE channel_remote_orders SET status=${state},reason=${result.message ?? null},updated_at=now()
    WHERE integration_id=${integrationId} AND external_id=${String(order.id)} AND fingerprint=${fingerprint}`);
  return result;
}

async function applyOrder(
  integration: WcIntegrationRow,
  order: WcOrderPayload,
  wcStatus: string,
): Promise<WebhookOutcome> {
  const integrationId = integration.id,
    businessId = integration.businessId;

  const [mapping] = await db
    .select({
      id: integrationOrderMappings.id,
      saleId: integrationOrderMappings.saleId,
      statusVersion: integrationOrderMappings.statusVersion,
    })
    .from(integrationOrderMappings)
    .where(
      and(
        eq(integrationOrderMappings.integrationId, integrationId),
        eq(integrationOrderMappings.externalOrderId, String(order.id)),
      ),
    );

  // Replay protection: ignore webhooks for already-terminal orders.
  if (mapping) {
    const [sale] = await db
      .select({ id: sales.id, status: sales.status, total: sales.finalTotal })
      .from(sales)
      .where(and(eq(sales.id, mapping.saleId), eq(sales.businessId,businessId)));
    if (sale && (order.line_items !== undefined || order.total !== undefined || order.currency !== undefined)) {
      const {rows} = await db.execute<{product:string|null; variation:string|null; quantity:number}>(sql`
        SELECT m.external_product_id AS product, m.external_variation_id AS variation, l.quantity
        FROM sale_items l LEFT JOIN integration_variant_mappings m ON m.business_id=l.business_id
          AND m.integration_id=${integrationId} AND m.ez_variant_id=l.variant_id
        WHERE l.business_id=${businessId} AND l.sale_id=${mapping.saleId}`);
      if (wooOrderChanged(order,sale.total,rows)) {
        const message = "Woo order "+order.id+" differs from the linked sale. Compare line items, total and holds before changing its status.";
        await logSync(integrationId,businessId,{jobType:"order_review",direction:"webhook",
          entityType:"sale",entityId:sale.id,status:"error",message});
        return {action:"ignored",message};
      }
    }

    if (sale && ["completed", "cancelled", "refunded"].includes(sale.status)) {
      if (
        sale.status === "completed" &&
        ["refunded", "cancelled"].includes(order.status.toLowerCase())
      ) {
        await logSync(integrationId, businessId, {
          jobType: "order_review",
          direction: "webhook",
          entityType: "sale",
          entityId: sale.id,
          status: "error",
          message:
            "Woo cancellation or refund after confirmation. Reconcile payment and stock manually.",
        });
      }
      return {
        action: "ignored",
        saleId: sale.id,
        message: "Order already reached a terminal state.",
      };
    }
  }

  return processWcOrder(integration, order, mapping, wcStatus);
}

// Overlap adjacent windows. Commit each receipt before advancing the high water mark.
// Existing stores without a checkpoint start with a bounded one-hour lookback.
export async function reconcileWooOrders(integrationId: number, until = new Date(Date.now() - 15000)) {
  const [site] = await db.select().from(integrations).where(eq(integrations.id, integrationId));
  if (
    !site ||
    site.status !== "connected" ||
    site.platform !== "woocommerce" ||
    (site.hookIds.length && !site.verifiedAt) ||
    integrationPaused("ORDERS", site.businessId)
  )
    return 0;
  const client = await clientFor(integrationId, "order");
  const start = site.orderCursor ?? new Date(until.getTime() - 3600000);
  if (start >= until) return 0;
  const end = new Date(Math.min(until.getTime(), start.getTime() + 3600000));
  let count = 0;
  for (let page = 1; page <= 50; page++) {
    const query = new URLSearchParams({
      modified_after: new Date(start.getTime() - 60000).toISOString(),
      modified_before: end.toISOString(),
      dates_are_gmt: "true",
      orderby: "modified",
      order: "asc",
      per_page: "100",
      page: String(page),
    });
    const orders = await client.request<WcOrderPayload[]>("GET", "/orders?" + query);
    if (!Array.isArray(orders)||orders.length>100) throw new BadRequestError("Check WooCommerce order read permissions.");
    for (const order of orders) {
      if (!order.date_modified_gmt) throw new BadRequestError("Order modification timestamp missing.");
      const result = await receiveOrder(site, order);
      if (result.action === "created" || result.action === "cancelled") count++;
    }
    if (orders.length < 100) {
      await db
        .update(integrations)
        .set({ orderCursor: end })
        .where(
          and(
            eq(integrations.id, integrationId),
            eq(integrations.status, "connected"),
            sql`webhook_token IS NOT DISTINCT FROM ${site.webhookToken} AND (order_cursor IS NULL OR order_cursor<${end.toISOString()})`,
          ),
        );
      await logSync(integrationId, site.businessId, {
        jobType: "order_reconcile",
        direction: "pull",
        status: "success",
        message: count + " orders recovered.",
      });
      return count;
    }
  }
  throw new ConflictError("Order volume exceeds the safe scan window. Review the checkpoint.");
}

function envBackendUrl(): string {
  // Late import avoided; env is already a static import above via config.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return process.env.BACKEND_URL?.trim() || "http://localhost:3000";
}

/**
 * Refund sync (Phase 9.5, outbound): when an ezPos sale with a WooCommerce
 * origin is refunded, push the refunded status to the store. Full refunds
 * set the WC order status to 'refunded'; partial refunds add an order note
 * instead (WC has no partial-status concept).
 */
/**
 * Fulfillment push-back (module two §7): when an online order ships or is
 * delivered, mirror the state to its WooCommerce origin ('shipped' →
 * 'processing', 'delivered' → 'completed' — Woo has no shipped status).
 * Fire-and-forget after commit; failures are logged, never thrown — manual
 * tracking still works without any courier API.
 */
export async function pushFulfillmentToWoocommerce(
  businessId: number,
  saleId: number,
  fulfillmentStatus: string,
): Promise<void> {
  let integrationId: number | null = null;
  try {
    const wcStatus =
      fulfillmentStatus === "delivered"
        ? "completed"
        : fulfillmentStatus === "shipped"
          ? "processing"
          : null;
    if (!wcStatus) return;
    const [mapping] = await db
      .select({
        integrationId: integrationOrderMappings.integrationId,
        externalOrderId: integrationOrderMappings.externalOrderId,
        status: integrations.status,
      })
      .from(integrationOrderMappings)
      .innerJoin(integrations, eq(integrations.id, integrationOrderMappings.integrationId))
      .where(
        and(
          eq(integrationOrderMappings.saleId, saleId),
          eq(integrationOrderMappings.businessId, businessId),
        ),
      )
      .limit(1);
    if (!mapping || mapping.status !== "connected" || !mapping.externalOrderId) {
      return;
    }
    integrationId = mapping.integrationId;
    const client = await clientFor(mapping.integrationId, "order");
    await client.updateOrderStatus(mapping.externalOrderId, wcStatus);
    await logSync(mapping.integrationId, businessId, {
      jobType: "order_webhook",
      direction: "push",
      entityType: "sale",
      entityId: saleId,
      status: "success",
      message: `Fulfillment ${fulfillmentStatus} pushed as ${wcStatus}.`,
    });
  } catch (err) {
    // Push-back is best-effort — the order timeline already records the
    // truth. Log the failure when we know the integration, never throw.
    if (integrationId !== null) {
      await logSync(integrationId, businessId, {
        jobType: "order_webhook",
        direction: "push",
        entityType: "sale",
        entityId: saleId,
        status: "error",
        message: `Fulfillment push-back failed: ${syncFailure(err)}`,
      }).catch(() => undefined);
    }
  }
}

export async function pushRefundToWoocommerce(
  businessId: number,
  saleId: number,
  refundedTotal: number,
  orderTotal: number | null,
  retry = false,
): Promise<void> {
  const [mapping] = await db
    .select({
      integrationId: integrationOrderMappings.integrationId,
      externalOrderId: integrationOrderMappings.externalOrderId,
      platform: integrations.platform,
      status: integrations.status,
    })
    .from(integrationOrderMappings)
    .innerJoin(integrations, eq(integrations.id, integrationOrderMappings.integrationId))
    .where(
      and(
        eq(integrationOrderMappings.saleId, saleId),
        eq(integrationOrderMappings.businessId, businessId),
      ),
    )
    .limit(1);
  if (!mapping || mapping.platform !== "woocommerce" || mapping.status !== "connected") {
    return;
  }

  try {
    const client = await clientFor(mapping.integrationId, "order");
    const full = orderTotal !== null && refundedTotal >= Number(orderTotal);
    if (full) {
      await client.request("PUT", `/orders/${mapping.externalOrderId}`, {
        status: "refunded",
      });
    } else {
      await client.request("POST", `/orders/${mapping.externalOrderId}/notes`, {
        note: `ezPos partial refund: ${refundedTotal} of ${orderTotal ?? "?"}.`,
      });
    }
    await logSync(mapping.integrationId, businessId, {
      jobType: "refund_sync",
      direction: "push",
      entityType: "sale",
      entityId: saleId,
      status: "success",
      message: full
        ? "Refund pushed — WooCommerce order marked refunded."
        : `Partial refund note added (${refundedTotal}).`,
    });
  } catch (err) {
    await logSync(mapping.integrationId, businessId, {
      jobType: "refund_sync",
      direction: "push",
      entityType: "sale",
      entityId: saleId,
      status: "error",
      message: syncFailure(err),
    });
    // A timeout can follow a committed POST. Only the idempotent status update can be retried.
    if (orderTotal === null || refundedTotal < Number(orderTotal)) {
      if (retry) throw new BadRequestError("Verify the partial refund note in WooCommerce.");
      return;
    }
    if (retry) throw err;
    if (err instanceof SyncStopped) return;
    await enqueueJob(businessId, mapping.integrationId, "refund_sync", {
      saleId,
      refundedTotal,
      orderTotal,
    });
  }
}

/**
 * Fire-safe post-refund hook: resolves the refunded total from the sale and
 * pushes the refund status to WooCommerce when the sale originated there.
 * Never throws — refund creation must not fail because of sync.
 */
export async function pushRefundStatusAfterCommit(
  businessId: number,
  saleId: number,
  recordedRefundTotal?: number,
): Promise<void> {
  void (async () => {
    try {
      const [sale] = await db
        .select({ finalTotal: sales.finalTotal })
        .from(sales)
        .where(eq(sales.id, saleId));
      await pushRefundToWoocommerce(
        businessId,
        saleId,
        recordedRefundTotal ?? Number(sale?.finalTotal ?? 0),
        sale?.finalTotal !== null && sale?.finalTotal !== undefined ? Number(sale.finalTotal) : null,
      );
    } catch (err) {
      console.error(`Refund sync failed for sale ${saleId}:`, err);
    }
  })();
}

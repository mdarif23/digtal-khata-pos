import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolvePriceListLines } from "../pricing/priceLists.service.js";
import { priceLists } from "../../db/schema/priceLists.js";
import { and, asc, eq, isNotNull, lte, sql, or } from "drizzle-orm";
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
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { totalReservedStockQuantity } from "../sales/posCardStockHolds.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { sales } from "../../db/schema/sales.js";
import { salePayments } from "../../db/schema/salePayments.js";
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
import {
  cancelOnlineOrder,
  confirmOnlineOrderInTx,
  createOnlineOrder,
} from "../commerce/orders.service.js";
import { roundMoney } from "../../utils/roundMoney.js";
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

const MAX_JOB_ATTEMPTS = 5;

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
  await db.insert(integrationSyncJobs).values({
    businessId,
    integrationId,
    jobType,
    payload,
  });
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
  const storeUrl = await assertPublicStoreUrl(input.storeUrl);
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
        ? `WooCommerce rejected the credentials: ${err.message}`
        : "Could not reach the WooCommerce store with these credentials.";
    throw new ConflictError(message);
  }

  const integrationId = db.transaction
    ? await db.transaction(async (tx) => {
        const [integration] = await tx
          .insert(integrations)
          .values({
            businessId,
            platform: "woocommerce",
            name: input.name,
            storeUrl,
            locationId: input.locationId ?? null,
            status: "connected",
            webhookSecret,
            syncPolicy: {
              products: "push",
              price: "ezpos_master",
              description: "wc_master",
              inventory: "ezpos_master",
            },
          })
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
      })
    : 0;

  // Register the order webhook on the store (best effort — connection stays,
  // a failed webhook registration is retried by the next sync).
  let deliveryUrl = `${envBackendUrl()}/api/integrations/woocommerce/webhook/${webhookSecret}`;
  try {
    await client.createWebhook(webhookSecret, deliveryUrl);
  } catch (err) {
    await logSync(integrationId, businessId, {
      jobType: "webhook_register",
      direction: "push",
      status: "error",
      message: `Webhook registration failed: ${(err as Error).message}`,
    });
    deliveryUrl = "";
  }

  await logSync(integrationId, businessId, {
    jobType: "connect",
    direction: "push",
    entityType: "integration",
    entityId: integrationId,
    status: "success",
    message: "Store connected.",
  });

  // Initial product synchronization.
  await enqueueJob(businessId, integrationId, "product_push", {});

  return { integrationId, webhookDeliveryUrl: deliveryUrl };
}

export async function disconnectIntegration(
  businessId: number,
  integrationId: number,
): Promise<void> {
  const [integration] = await db
    .select({ id: integrations.id })
    .from(integrations)
    .where(
      and(
        eq(integrations.id, integrationId),
        eq(integrations.businessId, businessId),
      ),
    );
  if (!integration) {
    throw new NotFoundError("Integration not found.");
  }
  await db
    .update(integrations)
    .set({ status: "disconnected", updatedAt: new Date() })
    .where(eq(integrations.id, integrationId));
  await logSync(integrationId, businessId, {
    jobType: "disconnect",
    direction: "push",
    status: "success",
    message: "Store disconnected. Order history preserved.",
  });
}

async function credentialsFor(
  integrationId: number,
): Promise<{ storeUrl: string; consumerKey: string; consumerSecret: string; webhookSecret: string | null }> {
  const [integration] = await db
    .select({
      storeUrl: integrations.storeUrl,
      webhookSecret: integrations.webhookSecret,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
  if (!integration?.storeUrl) {
    throw new NotFoundError("Integration not found.");
  }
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
  return {
    storeUrl: integration.storeUrl,
    consumerKey: decrypted.consumerKey,
    consumerSecret: decrypted.consumerSecret,
    webhookSecret: integration.webhookSecret,
  };
}

// ---------------------------------------------------------------------------
// Product push + inventory push
// ---------------------------------------------------------------------------

/** Pushes all not-yet-mapped active products of the business to the store. */
async function pushMappedListPrices(client: WoocommerceClient, businessId: number, integrationId: number, locationId: number) {
  const [activeList] = await db.select({ id: priceLists.id }).from(priceLists)
    .where(and(eq(priceLists.businessId, businessId), eq(priceLists.isActive, true))).limit(1);
  if (!activeList) return 0;
  const [simple, variations] = await Promise.all([
    db.select({
      variantId: productVariants.id, unitPrice: productVariants.sellingPrice,
      externalProductId: integrationProductMappings.externalProductId,
    }).from(integrationProductMappings)
      .innerJoin(products, and(eq(products.id, integrationProductMappings.ezProductId), eq(products.businessId, businessId), sql`NOT coalesce(${products.hasVariants}, false)`))
      .innerJoin(productVariants, and(eq(productVariants.productId, products.id), eq(productVariants.businessId, businessId),
        eq(productVariants.isDefault, true), eq(productVariants.status, "active")))
      .where(and(eq(integrationProductMappings.businessId, businessId), eq(integrationProductMappings.integrationId, integrationId))),
    db.select({
      variantId: productVariants.id, unitPrice: productVariants.sellingPrice,
      externalProductId: integrationVariantMappings.externalProductId,
      externalVariationId: integrationVariantMappings.externalVariationId,
    }).from(integrationVariantMappings)
      .innerJoin(productVariants, and(eq(productVariants.id, integrationVariantMappings.ezVariantId),
        eq(productVariants.businessId, businessId), eq(productVariants.status, "active")))
      .where(and(eq(integrationVariantMappings.businessId, businessId), eq(integrationVariantMappings.integrationId, integrationId),
        isNotNull(integrationVariantMappings.externalVariationId), isNotNull(integrationVariantMappings.externalProductId))),
  ]);
  const mapped = [...simple.map((row) => ({ ...row, externalVariationId: null })), ...variations];
  const prices = await resolvePriceListLines(db, {
    businessId, locationId, customerId: null, channel: "woocommerce",
  }, mapped.map((row) => ({ variantId: row.variantId, quantity: 1, unitPrice: row.unitPrice })), { catalog: true });
  let pushed = 0;
  for (const [index, row] of mapped.entries()) {
    const price = prices[index];
    if (!price) continue;
    const endpoint = row.externalVariationId
      ? `/products/${row.externalProductId}/variations/${row.externalVariationId}`
      : `/products/${row.externalProductId}`;
    try {
      await client.request("PUT", endpoint, { regular_price: price.unitPrice.toFixed(2) });
      await logSync(integrationId, businessId, {
        jobType: "product_push", direction: "push", entityType: "variant", entityId: row.variantId,
        status: "success", payload: { priceListId: price.source.listId, regularPrice: price.unitPrice },
      });
      pushed += 1;
    } catch (error) {
      await logSync(integrationId, businessId, {
        jobType: "product_push", direction: "push", entityType: "variant", entityId: row.variantId,
        status: "error", message: (error as Error).message,
      });
    }
  }
  return pushed;
}

export async function pushProducts(integrationId: number, options: { updateMappedPrices?: boolean } = {}): Promise<number> {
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
  if (!planHasFeature(entitlements, "woocommerceIntegration")) {
    await logSync(integrationId, businessId, {
      jobType: "entitlement",
      direction: "push",
      status: "error",
      message: "Plan no longer includes WooCommerce integration — sync paused.",
    });
    return 0;
  }
  const creds = await credentialsFor(integrationId);
  const client = new WoocommerceClient(creds);

  const locationId =
    integration.locationId ??
    (
      await db
        .select({ id: locations.id })
        .from(locations)
        .where(
          and(
            eq(locations.businessId, businessId),
            eq(locations.isDefault, true),
          ),
        )
        .limit(1)
    )[0]?.id;
  if (!locationId) throw new Error("Business has no location to sync stock from.");

  const rows = await db
    .select({
      productId: products.id,
      name: products.name,
      description: products.description,
      hasVariants: products.hasVariants,
      variantId: productVariants.id,
      sku: productVariants.sku,
      price: productVariants.sellingPrice,
      isDefault: productVariants.isDefault,
      imageUrl: sql<string | null>`(
        SELECT pi.image_url FROM product_images pi
        WHERE pi.product_id = ${products.id} AND pi.visible AND pi.option_id IS NULL
        ORDER BY pi.is_primary DESC, pi.sort_order ASC LIMIT 1
      )`,
      quantity: inventoryStock.quantity,
      reservedQuantity: totalReservedStockQuantity,
    })
    .from(products)
    .leftJoin(
      productVariants,
      and(
        eq(productVariants.productId, products.id),
        eq(productVariants.status, "active"),
      ),
    )
    .leftJoin(
      inventoryStock,
      and(
        eq(inventoryStock.variantId, productVariants.id),
        eq(inventoryStock.locationId, locationId),
      ),
    )
    .where(
      and(
        eq(products.businessId, businessId),
        eq(products.status, "active"),
        sql`NOT EXISTS (
          SELECT 1 FROM integration_product_mappings m
          WHERE m.integration_id = ${integrationId}
            AND m.ez_product_id = ${products.id}
        )`,
      ),
    )
    .orderBy(asc(products.id))
    .limit(100);

  const pushLines = rows.flatMap((row) => row.variantId == null ? [] : [{
    variantId: row.variantId, quantity: 1, unitPrice: Number(row.price ?? 0),
  }]);
  const listedPrices = await resolvePriceListLines(db, {
    businessId, locationId, customerId: null, channel: "woocommerce",
  }, pushLines, { catalog: true });
  const listedByVariant = new Map(pushLines.map((line, index) => [line.variantId, listedPrices[index]?.unitPrice ?? line.unitPrice]));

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
        available: Math.max(
          0,
          (row.quantity ?? 0) - (row.reservedQuantity ?? 0),
        ),
      });
    }
  }

  let pushed = 0;
  for (const entry of grouped.values()) {
    try {
      const availableByVariant = new Map(
        entry.lines.map((l) => [l.variantId, l.available]),
      );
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

      const created = await client.request(
        "POST",
        "/products",
        wcProduct,
      ) as unknown as { id: number };
      await db.insert(integrationProductMappings).values({
        businessId,
        integrationId,
        ezProductId: entry.productId,
        externalProductId: String(created.id),
        lastPushedAt: new Date(),
      });

      for (const variation of variations) {
        const createdVariation = await client.request(
          "POST",
          `/products/${created.id}/variations`,
          variation.payload,
        ) as unknown as { id: number };
        const variantId = entry.lines.find(
          (l) => l.sku === variation.sku,
        )?.variantId;
        if (variantId) {
          await db.insert(integrationVariantMappings).values({
            businessId,
            integrationId,
            ezVariantId: variantId,
            externalVariationId: String(createdVariation.id),
            externalProductId: String(created.id),
            lastPushedAt: new Date(),
          });
        }
      }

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
      await logSync(integrationId, businessId, {
        jobType: "product_push",
        direction: "push",
        entityType: "product",
        entityId: entry.productId,
        status: "error",
        message: (err as Error).message,
      });
      await enqueueJob(businessId, integrationId, "product_push", {
        ezProductId: entry.productId,
      });
    }
  }
  await db
    .update(integrations)
    .set({ lastSyncAt: new Date() })
    .where(eq(integrations.id, integrationId));
  return pushed + updatedPrices;
}

/** Pushes current online availability for every mapped variant. */
export async function pushCustomerUpdates(integrationId: number): Promise<number> {
  const [integration] = await db
    .select({
      businessId: integrations.businessId,
      customerSyncEnabled: integrations.customerSyncEnabled,
      customerSyncedAt: integrations.customerSyncedAt,
    })
    .from(integrations)
    .where(eq(integrations.id, integrationId));
  if (!integration) throw new NotFoundError("Integration not found.");
  if (!integration.customerSyncEnabled) return 0;
  const businessId = integration.businessId;

  const entitlements = await getEntitlements(businessId);
  if (!planHasFeature(entitlements, "woocommerceIntegration")) {
    await logSync(integrationId, businessId, {
      jobType: "customer_push",
      direction: "push",
      status: "error",
      message: "Plan no longer includes WooCommerce integration — sync paused.",
    });
    return 0;
  }

  const creds = await credentialsFor(integrationId);
  const client = new WoocommerceClient(creds);

  const watermark = integration.customerSyncedAt ?? new Date(0);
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
        sql`${customers.updatedAt} > ${watermark.toISOString()}`,
      ),
    )
    .orderBy(asc(customers.id))
    .limit(50);
  if (batch.length === 0) {
    await db
      .update(integrations)
      .set({ customerSyncedAt: new Date() })
      .where(eq(integrations.id, integrationId));
    return 0;
  }

  let pushed = 0;
  for (const customer of batch) {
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
      await logSync(integrationId, businessId, {
        jobType: "customer_push",
        direction: "push",
        status: "error",
        message: `Customer ${customer.id}: ${(err as Error).message}`,
      });
    }
  }

  await db
    .update(integrations)
    .set({ customerSyncedAt: new Date() })
    .where(eq(integrations.id, integrationId));
  await logSync(integrationId, businessId, {
    jobType: "customer_push",
    direction: "push",
    status: "success",
    message: `Pushed ${pushed}/${batch.length} customer(s)`,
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
  if (!planHasFeature(entitlements, "woocommerceIntegration")) {
    await logSync(integrationId, businessId, {
      jobType: "entitlement",
      direction: "push",
      status: "error",
      message: "Plan no longer includes WooCommerce integration — sync paused.",
    });
    return 0;
  }
  const creds = await credentialsFor(integrationId);
  const client = new WoocommerceClient(creds);
  const locationId =
    integration.locationId ??
    (
      await db
        .select({ id: locations.id })
        .from(locations)
        .where(
          and(
            eq(locations.businessId, businessId),
            eq(locations.isDefault, true),
          ),
        )
        .limit(1)
    )[0]?.id;
  if (!locationId) return 0;

  const mapped = await db
    .select({
      ezVariantId: integrationVariantMappings.ezVariantId,
      externalProductId: integrationVariantMappings.externalProductId,
      externalVariationId: integrationVariantMappings.externalVariationId,
      quantity: inventoryStock.quantity,
      reservedQuantity: totalReservedStockQuantity,
    })
    .from(integrationVariantMappings)
    .leftJoin(
      inventoryStock,
      and(
        eq(inventoryStock.variantId, integrationVariantMappings.ezVariantId),
        eq(inventoryStock.locationId, locationId),
      ),
    )
    .where(
      and(
        eq(integrationVariantMappings.integrationId, integrationId),
        eq(integrationVariantMappings.businessId, businessId),
      ),
    )
    .limit(500);

  let pushedCount = 0;
  for (const row of mapped) {
    const available = Math.max(
      0,
      (row.quantity ?? 0) - (row.reservedQuantity ?? 0),
    );
    try {
      if (row.externalVariationId) {
        await client.updateVariationStock(
          row.externalProductId ?? "",
          row.externalVariationId,
          available,
        );
      } else {
        const [productMapping] = await db
          .select({
            externalProductId: integrationProductMappings.externalProductId,
          })
          .from(integrationProductMappings)
          .where(
            and(
              eq(integrationProductMappings.integrationId, integrationId),
              eq(
                integrationProductMappings.ezProductId,
                (
                  await db
                    .select({
                      productId: productVariants.productId,
                    })
                    .from(productVariants)
                    .where(
                      eq(productVariants.id, row.ezVariantId),
                    )
                )[0]?.productId ?? 0,
              ),
            ),
          );
        if (!productMapping) continue;
        await client.updateProductStock(
          productMapping.externalProductId,
          available,
        );
      }
      pushedCount += 1;
    } catch (err) {
      await logSync(integrationId, businessId, {
        jobType: "stock_push",
        direction: "push",
        entityType: "variant",
        entityId: row.ezVariantId,
        status: "error",
        message: (err as Error).message,
      });
    }
  }
  await db
    .update(integrations)
    .set({ lastSyncAt: new Date() })
    .where(eq(integrations.id, integrationId));
  return pushedCount;
}

// ---------------------------------------------------------------------------
// Sync job queue (scheduler-driven)
// ---------------------------------------------------------------------------

export async function processSyncJobs(now: Date = new Date()): Promise<{
  processed: number;
  failed: number;
}> {
  const due = await db
    .select({
      id: integrationSyncJobs.id,
      businessId: integrationSyncJobs.businessId,
      integrationId: integrationSyncJobs.integrationId,
      jobType: integrationSyncJobs.jobType,
      payload: integrationSyncJobs.payload,
      attempts: integrationSyncJobs.attempts,
      maxAttempts: integrationSyncJobs.maxAttempts,
    })
    .from(integrationSyncJobs)
    .where(
      and(
        eq(integrationSyncJobs.status, "queued"),
        lte(integrationSyncJobs.nextAttemptAt, now),
      ),
    )
    .for("update", { skipLocked: true })
    .limit(20);

  let processed = 0;
  let failed = 0;
  for (const job of due) {
    await db
      .update(integrationSyncJobs)
      .set({ status: "running", updatedAt: new Date() })
      .where(eq(integrationSyncJobs.id, job.id));
    try {
      if (job.jobType === "product_push") {
        const ezProductId = job.payload?.ezProductId;
        if (typeof ezProductId === "number") {
          await pushSingleProduct(job.integrationId, ezProductId);
        } else {
          await pushProducts(job.integrationId);
        }
      } else if (job.jobType === "stock_push") {
        await pushStockLevels(job.integrationId);
      } else if (job.jobType === "refund_sync") {
        const saleId = Number(job.payload?.saleId);
        const refundedTotal = Number(job.payload?.refundedTotal ?? 0);
        const orderTotal = job.payload?.orderTotal
          ? Number(job.payload.orderTotal)
          : null;
        await pushRefundToWoocommerce(
          job.businessId,
          saleId,
          refundedTotal,
          orderTotal,
        );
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
        const creds = await credentialsFor(job.integrationId);
        const client = new WoocommerceClient({
          storeUrl: creds.storeUrl,
          consumerKey: creds.consumerKey,
          consumerSecret: creds.consumerSecret,
        });
        const order = (await client.getOrder(wcOrderId)) as WcOrderPayload;
        const [mapping] = await db
          .select({
            id: integrationOrderMappings.id,
            saleId: integrationOrderMappings.saleId,
            statusVersion: integrationOrderMappings.statusVersion,
          })
          .from(integrationOrderMappings)
          .where(
            and(
              eq(integrationOrderMappings.integrationId, job.integrationId),
              eq(integrationOrderMappings.externalOrderId, String(order.id)),
            ),
          );
        const outcome = await processWcOrder(
          integration,
          order,
          mapping,
          String(order.status ?? "").toLowerCase(),
        );
        await logSync(job.integrationId, job.businessId, {
          jobType: "order_webhook_retry",
          direction: "webhook",
          ...(mapping ? { entityType: "sale" as const } : {}),
          entityId: outcome.saleId ?? null,
          status: "success",
          message: `Retry for order ${String(wcOrderId)}: ${outcome.action}.`,
        });
      }
      await db
        .update(integrationSyncJobs)
        .set({ status: "succeeded", updatedAt: new Date() })
        .where(eq(integrationSyncJobs.id, job.id));
      processed += 1;
    } catch (err) {
      const attempts = job.attempts + 1;
      const dead = attempts >= job.maxAttempts;
      const backoffMinutes = Math.min(60, 2 ** attempts);
      await db
        .update(integrationSyncJobs)
        .set({
          status: dead ? "dead" : "queued",
          attempts,
          lastError: (err as Error).message.slice(0, 1000),
          nextAttemptAt: new Date(now.getTime() + backoffMinutes * 60_000),
          updatedAt: new Date(),
        })
        .where(eq(integrationSyncJobs.id, job.id));
      failed += 1;
      await logSync(job.integrationId, job.businessId, {
        jobType: job.jobType,
        direction: "push",
        status: "error",
        message: `Job attempt ${attempts}: ${(err as Error).message}`,
      });
    }
  }
  return { processed, failed };
}

async function pushSingleProduct(
  integrationId: number,
  ezProductId: number,
): Promise<void> {
  // Reuse the batch push scoped by a NOT-EXISTS that matches only this
  // product — implemented as a full push (the query already skips mapped
  // products; pushing all remaining is acceptable for v1 volumes).
  void ezProductId;
  await pushProducts(integrationId);
}

// ---------------------------------------------------------------------------
// WooCommerce webhook ingestion (order.created/updated)
// ---------------------------------------------------------------------------

/**
 * WB-01 follow-through: Woo `processing`/`completed` mean the money was
 * ALREADY taken in Woo. Record that capture as a first-class salePayments
 * row, then confirm PREPAID. Confirming with no payment row (the pre-WB-01
 * behavior) marked COD orders paid → uncollectable 1040; plain confirming
 * (letting confirmOnlineOrderInTx derive) flips a PAID-in-Woo order to
 * COD/unpaid. The capture row IS the semantic difference between the two.
 */
async function confirmWooPaidOrder(
  businessId: number,
  saleId: number,
  reference: string,
): Promise<{ saleId: number; duplicated?: boolean }> {
  return db.transaction(async (tx) => {
    const [sale] = await tx
      .select({
        status: sales.status,
        finalTotal: sales.finalTotal,
        customerId: sales.customerId,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale) throw new Error("Order not found.");
    if (sale.status !== "pending") {
      return { saleId, duplicated: sale.status === "completed" };
    }
    const total = roundMoney(Number(sale.finalTotal ?? 0));
    // Idempotent against any other capture (retry storms, storefront prepay):
    // only the unpaid shortfall becomes a Woo capture row.
    const [captured] = await tx
      .select({ sum: sql<string>`coalesce(sum(${salePayments.amount}), 0)` })
      .from(salePayments)
      .where(
        and(
          eq(salePayments.saleId, saleId),
          eq(salePayments.businessId, businessId),
        ),
      );
    const shortfall = roundMoney(total - Number(captured?.sum ?? 0));
    if (shortfall > 0) {
      await tx.insert(salePayments).values({
        businessId,
        saleId,
        customerId: sale.customerId ?? null,
        amount: shortfall,
        paymentMethod: "woocommerce",
        reference,
        gatewayFee: 0,
        notes: `Captured in WooCommerce before sync (webhook reference ${reference})`,
      });
    }
    await confirmOnlineOrderInTx(tx, businessId, saleId, {
      paymentMode: "prepaid",
    });
    return { saleId };
  });
}

export async function processOrderWebhookByToken(
  token: string,
  rawBody: string,
  signature: string | undefined,
): Promise<WebhookOutcome> {
  if (!token) return { action: "ignored", message: "Missing webhook token." };
  const [integration] = await db
    .select({ id: integrations.id })
    .from(integrations)
    .where(eq(integrations.webhookSecret, token))
    .limit(1);
  if (!integration) {
    return { action: "ignored", message: "Unknown webhook token." };
  }
  return processOrderWebhook(integration.id, rawBody, signature);
}

export function verifyWebhookSignature(
  rawBody: string,
  secret: string,
  signature: string,
): boolean {
  const expected = createHmac("sha256", secret)
    .update(rawBody)
    .digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  // O3-003: timing-safe compare (Buffer.equals short-circuits — the comms
  // verifier already models the correct timingSafeEqual pattern).
  return a.length === b.length && timingSafeEqual(a, b);
}

interface WcOrderPayload {
  id: number;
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
  if (order.total === undefined) return undefined;
  const amount = (value: string | undefined) => {
    if (typeof value !== "string" || !/^\d{1,8}(\.\d{1,2})?$/.test(value)) {
      throw new BadRequestError("WooCommerce sent an invalid order amount.");
    }
    return Number(value);
  };
  if (order.currency !== "BDT") throw new BadRequestError("WooCommerce order currency must be BDT.");
  const lines = (order.line_items ?? []).map((line) => ({
    subtotal: amount(line.subtotal), net: amount(line.total), vat: amount(line.total_tax),
  }));
  const total = amount(order.total);
  const vat = amount(order.total_tax);
  const deliveryFee = amount(order.shipping_total);
  if (lines.some((line) => line.subtotal < line.net) ||
    Math.round((lines.reduce((sum, line) => sum + line.net, 0) + vat + deliveryFee) * 100) !== Math.round(total * 100)) {
    throw new BadRequestError("WooCommerce order amounts require reconciliation before import.");
  }
  return { lines, total, vat, deliveryFee };
}

interface WebhookOutcome {
  action: "created" | "confirmed" | "cancelled" | "ignored" | "failed";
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
 * Channel-agnostic order processing core: create/confirm/cancel an ezPos
 * order from a WooCommerce order payload. Shared by the live webhook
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
    if (!mapping) {
      // Create the ezPos order from mapped line items.
      const lines: { variantId: number; quantity: number }[] = [];
      for (const item of order.line_items ?? []) {
        const externalId = String(item.variation_id || item.product_id || "");
        // Variation mapping first (variable products), then the product
        // mapping's default variant (simple products).
        const [variantMapping] = await db
          .select({ ezVariantId: integrationVariantMappings.ezVariantId })
          .from(integrationVariantMappings)
          .where(
            and(
              eq(integrationVariantMappings.integrationId, integrationId),
              or(
                eq(integrationVariantMappings.externalVariationId, externalId),
                eq(integrationVariantMappings.externalProductId, externalId),
              )!,
            ),
          )
          .limit(1);
        if (variantMapping) {
          lines.push({
            variantId: variantMapping.ezVariantId,
            quantity: item.quantity,
          });
          continue;
        }
        const [productMapping] = await db
          .select({ ezProductId: integrationProductMappings.ezProductId })
          .from(integrationProductMappings)
          .where(
            and(
              eq(integrationProductMappings.integrationId, integrationId),
              eq(integrationProductMappings.externalProductId, externalId),
            ),
          )
          .limit(1);
        if (!productMapping) {
          throw new Error(
            `No ezPos mapping for WooCommerce item ${externalId} — run a product sync first.`,
          );
        }
        const [defaultVariant] = await db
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
          .limit(1);
        if (!defaultVariant) {
          throw new Error(
            `Mapped product ${productMapping.ezProductId} has no active variant.`,
          );
        }
        lines.push({
          variantId: defaultVariant.id,
          quantity: item.quantity,
        });
      }
      if (lines.length === 0) {
        return { action: "ignored", message: "Webhook order has no line items." };
      }

      const name =
        [order.billing?.first_name, order.billing?.last_name]
          .filter(Boolean)
          .join(" ")
          .trim() || "WooCommerce customer";

      const created = await createOnlineOrder({
        businessId,
        channel: "woocommerce",
        integrationId,
        externalOrderId: String(order.id),
        externalCustomerId: typeof order.customer_id === "number" && Number.isSafeInteger(order.customer_id) && order.customer_id > 0
          ? String(order.customer_id) : null,
        externalOrderNumber: order.number ?? null,
        locationId: integration.locationId,
        customer: {
          name,
          phone: order.billing?.phone ?? null,
          email: order.billing?.email ?? null,
          address: [order.shipping?.address_1, order.shipping?.city]
            .filter(Boolean)
            .join(", ") || null,
        },
        lines,
        externalPricing: readWooCommerceAmounts(order),
        idempotencyKey: `wc:${integrationId}:${order.id}`,
        paymentMethod:
          order.payment_method_title ?? order.payment_method ?? null,
        note: `WooCommerce order ${order.number ?? order.id} (${wcStatus})`,
      });

      await db.insert(integrationOrderMappings).values({
        businessId,
        integrationId,
        saleId: created.saleId,
        externalOrderId: String(order.id),
        externalOrderNumber: order.number ?? null,
        statusVersion: 1,
        lastWebhookAt: new Date(),
      });
      await logSync(integrationId, businessId, {
        jobType: "order_webhook",
        direction: "webhook",
        entityType: "sale",
        entityId: created.saleId,
        status: "success",
        message: `Order ${order.id} (${wcStatus}) created.`,
      });

      // 'processing'/'completed' mean paid → record the Woo capture and
      // confirm prepaid (see confirmWooPaidOrder). COD orders stay pending
      // until marked paid in the portal.
      if (wcStatus === "processing" || wcStatus === "completed") {
        await confirmWooPaidOrder(businessId, created.saleId, String(order.id));
        return { action: "confirmed", saleId: created.saleId };
      }
      return { action: "created", saleId: created.saleId };
    }

    // Existing order → status transition.
    const saleId = mapping.saleId;
    if (
      wcStatus === "cancelled" ||
      wcStatus === "failed" ||
      wcStatus === "refunded"
    ) {
      await cancelOnlineOrder(businessId, saleId, `WooCommerce ${wcStatus}`);
      await db
        .update(integrationOrderMappings)
        .set({
          statusVersion: mapping.statusVersion + 1,
          lastWebhookAt: new Date(),
        })
        .where(eq(integrationOrderMappings.id, mapping.id));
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
    if (wcStatus === "processing" || wcStatus === "completed") {
      await confirmWooPaidOrder(businessId, saleId, String(order.id));
      await db
        .update(integrationOrderMappings)
        .set({
          statusVersion: mapping.statusVersion + 1,
          lastWebhookAt: new Date(),
        })
        .where(eq(integrationOrderMappings.id, mapping.id));
      await logSync(integrationId, businessId, {
        jobType: "order_webhook",
        direction: "webhook",
        entityType: "sale",
        entityId: saleId,
        status: "success",
        message: `Order ${order.id} confirmed (${wcStatus}).`,
      });
      return { action: "confirmed", saleId };
    }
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
  if (
    !signature ||
    !verifyWebhookSignature(rawBody, integration.webhookSecret, signature)
  ) {
    return { action: "ignored", message: "Invalid webhook signature." };
  }
  if (integration.status !== "connected") {
    return { action: "ignored", message: "Integration is not connected." };
  }

  const order = JSON.parse(rawBody) as WcOrderPayload;
  const businessId = integration.businessId;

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
      .select({ id: sales.id, status: sales.status })
      .from(sales)
      .where(eq(sales.id, mapping.saleId));
    if (sale && ["completed", "cancelled", "refunded"].includes(sale.status)) {
      return {
        action: "ignored",
        saleId: sale.id,
        message: "Order already reached a terminal state.",
      };
    }
  }


  const wcStatus = order.status.toLowerCase();

  try {
    return await processWcOrder(integration, order, mapping, wcStatus);
  } catch (err) {
    await logSync(integrationId, businessId, {
      jobType: "order_webhook",
      direction: "webhook",
      status: "error",
      message: `Order ${order.id}: ${(err as Error).message}`,
      payload: { wcStatus },
    });
    // Enqueue a retry job — webhooks must never be silently lost.
    await enqueueJob(businessId, integrationId, "order_webhook_retry", {
      wcOrderId: order.id,
      wcStatus,
    });
    return {
      action: "failed",
      message: (err as Error).message,
    };
  }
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
      .innerJoin(
        integrations,
        eq(integrations.id, integrationOrderMappings.integrationId),
      )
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
    const creds = await credentialsFor(mapping.integrationId);
    const client = new WoocommerceClient({
      storeUrl: creds.storeUrl,
      consumerKey: creds.consumerKey,
      consumerSecret: creds.consumerSecret,
    });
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
        message: `Fulfillment push-back failed: ${(err as Error).message}`,
      }).catch(() => undefined);
    }
  }
}

export async function pushRefundToWoocommerce(
  businessId: number,
  saleId: number,
  refundedTotal: number,
  orderTotal: number | null,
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
    const creds = await credentialsFor(mapping.integrationId);
    const client = new WoocommerceClient(creds);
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
      message: (err as Error).message,
    });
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
        sale?.finalTotal !== null && sale?.finalTotal !== undefined
          ? Number(sale.finalTotal)
          : null,
      );
    } catch (err) {
      console.error(`Refund sync failed for sale ${saleId}:`, err);
    }
  })();
}

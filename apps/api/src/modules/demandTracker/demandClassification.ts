import { and, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { nameTokens } from "./demandMatching.js";
import type { AvailabilityClass } from "./demand.schemas.js";

/**
 * Availability classification for a requested name, against the REAL
 * catalog and stock (master prompt §4: distinguish catalog-missing vs
 * out-of-stock-here vs unavailable-here vs inactive — the purchasing
 * decision differs for each). Stock is variant-grain (inventory_stock is
 * keyed business × variant × location); "here" is the requesting location,
 * "elsewhere" is any other location of the same business.
 */

export interface CatalogCandidate {
  productId: number;
  productName: string;
  variantId: number;
  sku: string;
  variantStatus: string;
  productStatus: string;
  isDefault: boolean;
  /** Stock at the requesting location; 0 also covers "no row there". */
  quantityHere: number;
  /** Stock at any other location of the same business. */
  quantityElsewhere: number;
}

export interface AvailabilityResult {
  class: AvailabilityClass;
  /** Strongest catalog match, when the name already exists in the catalog. */
  matched: CatalogCandidate | null;
  /** Up to 5 catalog candidates for the "this product exists" hint. */
  candidates: CatalogCandidate[];
}

const MAX_CANDIDATES = 5;

/**
 * Bounded catalog lookup: ILIKE over the name tokens (name/SKU), newest
 * products first. Server-side search here is intentionally cheap — the POS
 * catalog autocomplete uses the client cache; this is only for
 * classification and duplicate-product hints.
 */
async function findCatalogCandidates(
  businessId: number,
  rawName: string,
): Promise<CatalogCandidate[]> {
  const tokens = nameTokens(rawName);
  if (tokens.length === 0) return [];

  const matchFilter = or(
    ...tokens.flatMap((token) => [
      ilike(products.name, `%${token}%`),
      ilike(productVariants.sku, `%${token}%`),
    ]),
  );
  if (!matchFilter) return [];

  const rows = await db
    .select({
      productId: products.id,
      productName: products.name,
      productStatus: products.status,
      variantId: productVariants.id,
      sku: productVariants.sku,
      variantStatus: productVariants.status,
      isDefault: productVariants.isDefault,
    })
    .from(productVariants)
    .innerJoin(
      products,
      and(
        eq(products.id, productVariants.productId),
        eq(products.businessId, businessId),
      ),
    )
    .where(and(eq(productVariants.businessId, businessId), matchFilter))
    .orderBy(sql`${products.createdAt} DESC`)
    .limit(MAX_CANDIDATES * 2);

  return rows.slice(0, MAX_CANDIDATES).map((row) => ({
    productId: row.productId,
    productName: row.productName,
    variantId: row.variantId,
    sku: row.sku,
    // Legacy rows predate the status columns; POS treats NULL as sellable.
    variantStatus: row.variantStatus ?? "active",
    productStatus: row.productStatus ?? "active",
    isDefault: row.isDefault ?? false,
    quantityHere: 0,
    quantityElsewhere: 0,
  }));
}

/** One stock read for all candidate variants, split here/elsewhere. */
async function attachStock(
  businessId: number,
  locationId: number | null,
  candidates: CatalogCandidate[],
): Promise<void> {
  if (candidates.length === 0) return;
  const variantIds = candidates.map((c) => c.variantId);
  const stockRows = await db
    .select({
      variantId: inventoryStock.variantId,
      locationId: inventoryStock.locationId,
      quantity: inventoryStock.quantity,
    })
    .from(inventoryStock)
    .where(
      and(
        eq(inventoryStock.businessId, businessId),
        inArray(inventoryStock.variantId, variantIds),
        ne(inventoryStock.quantity, 0),
      ),
    );
  for (const candidate of candidates) {
    for (const row of stockRows) {
      if (row.variantId !== candidate.variantId) continue;
      const quantity = Math.max(0, Number(row.quantity));
      if (locationId !== null && row.locationId === locationId) {
        candidate.quantityHere += quantity;
      } else {
        candidate.quantityElsewhere += quantity;
      }
    }
  }
}

/**
 * Classify the requested name. `locationId` may be null (dashboard/manual
 * recordings without a counter) — then "here" stock is unknown and every
 * stock row reads as "elsewhere".
 */
export async function classifyAvailability(
  businessId: number,
  locationId: number | null,
  rawName: string,
): Promise<AvailabilityResult> {
  const candidates = await findCatalogCandidates(businessId, rawName);
  if (candidates.length === 0) {
    return { class: "catalog_missing", matched: null, candidates: [] };
  }
  await attachStock(businessId, locationId, candidates);

  const matched = candidates.find((c) => c.isDefault) ?? candidates[0] ?? null;
  if (!matched) {
    return { class: "catalog_missing", matched: null, candidates };
  }
  if (matched.productStatus !== "active" || matched.variantStatus !== "active") {
    return { class: "inactive", matched, candidates };
  }
  if (locationId !== null && matched.quantityHere > 0) {
    return { class: "in_stock_here", matched, candidates };
  }
  if (matched.quantityElsewhere > 0) {
    return { class: "unavailable_here", matched, candidates };
  }
  return { class: "out_of_stock_here", matched, candidates };
}

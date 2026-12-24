import { and, count, desc, eq, ilike, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { brands } from "../../db/schema/brands.js";
import { categories } from "../../db/schema/categories.js";
import { customers } from "../../db/schema/customers.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { locations } from "../../db/schema/locations.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { users } from "../../db/schema/users.js";
import {
  productDemands,
  productDemandRequests,
  productDemandSettings,
  productDemandStatusHistory,
} from "../../db/schema/productDemands.js";
import { recordAuditInTx } from "../../services/audit.js";
import type { Tx as AuditTx } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { notifyDemandLevelReached } from "./demandNotifications.js";
import {
  buildPurchaseSuggestion,
  fetchLinkedPurchase,
  fetchSupplierHints,
} from "./demandPurchaseBridge.js";
import {
  classifyAvailability,
  type AvailabilityResult,
} from "./demandClassification.js";
import {
  nameTokens,
  normalizeDemandKey,
  rankCandidates,
  type SuggestableDemand,
} from "./demandMatching.js";
import type {
  CreateDemandRequest,
  DemandLevel,
  DemandListQuery,
  DemandSettingsPatch,
} from "./demand.schemas.js";
import { updateDemandStatusInTx } from "./demandWorkflow.service.js";

/**
 * Demand tracker core: record a customer request (aggregating repeats into
 * one canonical demand), list demands for the tracker page, and suggest
 * previously requested names at the POS.
 *
 * Aggregation is serialized by upserting ON CONFLICT (business_id,
 * normalized_key) DO UPDATE: a new name inserts; an existing name takes a
 * row lock (concurrent recorders line up behind it) and returns the
 * existing demand. `xmax = 0` in RETURNING distinguishes insert from
 * update, which is what "aggregated" reports to the UI. Nothing fuzzy is
 * ever auto-merged — fuzzy matches ride along as suggestions only.
 */

type Tx = AuditTx | typeof db;

// ---------------------------------------------------------------------------
// Settings + demand level
// ---------------------------------------------------------------------------

export interface DemandSettingsRow {
  businessId: number;
  potentialThreshold: number;
  highThreshold: number;
  veryHighThreshold: number;
  ownerNotificationsEnabled: boolean;
  staleReviewDays: number;
}

async function getOrCreateSettingsInTx(
  tx: Tx,
  businessId: number,
): Promise<DemandSettingsRow> {
  const [existing] = await tx
    .select()
    .from(productDemandSettings)
    .where(eq(productDemandSettings.businessId, businessId))
    .limit(1);
  if (existing) return existing;
  const [created] = await tx
    .insert(productDemandSettings)
    .values({ businessId })
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  const [raced] = await tx
    .select()
    .from(productDemandSettings)
    .where(eq(productDemandSettings.businessId, businessId))
    .limit(1);
  return raced!;
}

export async function getOrCreateSettings(
  businessId: number,
): Promise<DemandSettingsRow> {
  return db.transaction((tx) => getOrCreateSettingsInTx(tx, businessId));
}

/** PATCH /settings — validated upstream (zod refine), audited here. */
export async function updateDemandSettings(
  businessId: number,
  patch: DemandSettingsPatch,
  updatedBy: number,
): Promise<DemandSettingsRow> {
  return db.transaction(async (tx) => {
    await getOrCreateSettingsInTx(tx, businessId);
    const [updated] = await tx
      .update(productDemandSettings)
      .set({
        potentialThreshold: patch.potentialThreshold,
        highThreshold: patch.highThreshold,
        veryHighThreshold: patch.veryHighThreshold,
        ownerNotificationsEnabled: patch.ownerNotificationsEnabled,
        staleReviewDays: patch.staleReviewDays,
        updatedBy,
        updatedAt: new Date(),
      })
      .where(eq(productDemandSettings.businessId, businessId))
      .returning();
    if (!updated) throw new Error("Demand settings row disappeared.");
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: updatedBy,
      action: "demand.settings.updated",
      entityType: "product_demand_settings",
      entityId: businessId,
      metadata: { ...patch },
    });
    return updated;
  });
}

export function computeDemandLevel(
  requestCount: number,
  settings: Pick<
    DemandSettingsRow,
    "potentialThreshold" | "highThreshold" | "veryHighThreshold"
  >,
): DemandLevel {
  if (requestCount >= settings.veryHighThreshold) return "very_high";
  if (requestCount >= settings.highThreshold) return "high";
  if (requestCount >= settings.potentialThreshold) return "potential";
  return "new";
}

// ---------------------------------------------------------------------------
// Demand trend (Phase 6) — pure function over two trailing windows
// ---------------------------------------------------------------------------

export type DemandTrend = "increasing" | "decreasing" | "stable";

/** Trailing window for the trend read (documented v1 constant). */
export const TREND_WINDOW_DAYS = 14;

/**
 * Compare the last 14 days of requests against the prior 14 days. Strict
 * inequality keeps it explainable: more requests recently = increasing,
 * fewer = decreasing, same = stable. Both windows empty = stable (no
 * signal, no fake arrow).
 */
export function computeDemandTrend(recent: number, prior: number): DemandTrend {
  if (recent > prior) return "increasing";
  if (recent < prior) return "decreasing";
  return "stable";
}

/** The two windowed request counts feeding computeDemandTrend. */
function trendCountsSql(demandColumn: unknown) {
  return {
    recent: sql<number>`(
      SELECT COUNT(*)::int FROM product_demand_requests tr
      WHERE tr.demand_id = ${demandColumn}
        AND tr.created_at >= now() - INTERVAL '${sql.raw(String(TREND_WINDOW_DAYS))} days'
    )`,
    prior: sql<number>`(
      SELECT COUNT(*)::int FROM product_demand_requests tr
      WHERE tr.demand_id = ${demandColumn}
        AND tr.created_at >= now() - INTERVAL '${sql.raw(String(TREND_WINDOW_DAYS * 2))} days'
        AND tr.created_at < now() - INTERVAL '${sql.raw(String(TREND_WINDOW_DAYS))} days'
    )`,
  };
}

// ---------------------------------------------------------------------------
// Response mappers
// ---------------------------------------------------------------------------

function toNumberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

function toDateOrIso(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toDemandSummary(row: typeof productDemands.$inferSelect, level: DemandLevel) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    level,
    availabilityClass: row.availabilityClass,
    categoryId: row.categoryId,
    brandId: row.brandId,
    modelSpec: row.modelSpec,
    productId: row.productId,
    variantId: row.variantId,
    linkedPurchaseId: row.linkedPurchaseId,
    mergedIntoId: row.mergedIntoId,
    requestCount: row.requestCount,
    uniqueCustomerCount: row.uniqueCustomerCount,
    anonymousRequestCount: row.anonymousRequestCount,
    totalRequestedQuantity: row.totalRequestedQuantity,
    confirmedInterestCount: row.confirmedInterestCount,
    estimatedBudgetMax: toNumberOrNull(row.estimatedBudgetMax),
    firstRequestedAt: toDateOrIso(row.firstRequestedAt),
    lastRequestedAt: toDateOrIso(row.lastRequestedAt),
    createdAt: toDateOrIso(row.createdAt),
  };
}

function toRequestDto(row: typeof productDemandRequests.$inferSelect) {
  return {
    id: row.id,
    demandId: row.demandId,
    locationId: row.locationId,
    customerId: row.customerId,
    customerName: row.customerName,
    contactPhone: row.contactPhone,
    contactEmail: row.contactEmail,
    quantity: row.quantity,
    estimatedBudget: toNumberOrNull(row.estimatedBudget),
    notes: row.notes,
    interestStatus: row.interestStatus,
    source: row.source,
    recordedBy: row.recordedBy,
    createdAt: toDateOrIso(row.createdAt),
  };
}

// ---------------------------------------------------------------------------
// Record a customer request (POST /api/product-demands/requests)
// ---------------------------------------------------------------------------

export interface CreateRequestResult {
  request: ReturnType<typeof toRequestDto>;
  demand: ReturnType<typeof toDemandSummary>;
  aggregated: boolean;
  replayed: boolean;
  availability: {
    class: AvailabilityResult["class"];
    matched: AvailabilityResult["matched"];
    candidates: AvailabilityResult["candidates"];
  };
  suggestions: ReturnType<typeof rankCandidates>;
}

async function findRequestByClientToken(
  businessId: number,
  clientToken: string,
) {
  const [row] = await db
    .select()
    .from(productDemandRequests)
    .where(
      and(
        eq(productDemandRequests.businessId, businessId),
        eq(productDemandRequests.clientToken, clientToken),
      ),
    )
    .limit(1);
  if (!row) return null;
  const [demand] = await db
    .select()
    .from(productDemands)
    .where(
      and(
        eq(productDemands.id, row.demandId),
        eq(productDemands.businessId, businessId),
      ),
    )
    .limit(1);
  if (!demand) return null;
  const settings = await getOrCreateSettings(businessId);
  return {
    request: toRequestDto(row),
    demand: toDemandSummary(demand, computeDemandLevel(demand.requestCount, settings)),
    aggregated: true,
    replayed: true,
  };
}

async function fetchFuzzyCandidates(
  businessId: number,
  normalizedKey: string,
  rawName: string,
): Promise<SuggestableDemand[]> {
  const tokens = nameTokens(rawName);
  if (tokens.length === 0) return [];
  return db
    .select({
      id: productDemands.id,
      name: productDemands.name,
      status: productDemands.status,
      requestCount: productDemands.requestCount,
    })
    .from(productDemands)
    .where(
      and(
        eq(productDemands.businessId, businessId),
        isNull(productDemands.mergedIntoId),
        ne(productDemands.normalizedKey, normalizedKey),
        or(...tokens.map((token) => ilike(productDemands.name, `%${token}%`))),
      ),
    )
    .orderBy(desc(productDemands.lastRequestedAt))
    .limit(50);
}

export async function createDemandRequest(
  businessId: number,
  locationId: number | null,
  data: CreateDemandRequest,
  actorUserId: number,
): Promise<CreateRequestResult> {
  const normalizedKey = normalizeDemandKey(data.name);
  if (normalizedKey.length === 0) {
    throw new BadRequestError("Product name is required.");
  }
  if (locationId === null) {
    throw new BadRequestError("A location is required to record a request.");
  }

  // Duplicate-submission guard: a replayed client token returns the
  // original request instead of recording a second one.
  if (data.clientToken) {
    const replay = await findRequestByClientToken(businessId, data.clientToken);
    if (replay) {
      return { ...replay, replayed: true, availability: { class: "catalog_missing", matched: null, candidates: [] }, suggestions: [] };
    }
  }

  // Read-only classification + fuzzy suggestions run outside the write
  // transaction; the tx only writes.
  const availability = await classifyAvailability(businessId, locationId, data.name);
  const fuzzyCandidates = await fetchFuzzyCandidates(businessId, normalizedKey, data.name);
  const suggestions = rankCandidates(data.name, fuzzyCandidates, 3);
  const budget = data.estimatedBudget != null ? data.estimatedBudget.toFixed(2) : null;

  const outcome = await db.transaction(async (tx) => {
    // Upsert-lock: new names insert; existing names lock the row and
    // return it, so concurrent recorders of the same product aggregate
    // behind one lock instead of racing two demands into existence.
    const [upserted] = await tx
      .insert(productDemands)
      .values({
        businessId,
        name: data.name,
        normalizedKey,
        categoryId: data.categoryId ?? null,
        brandId: data.brandId ?? null,
        modelSpec: data.modelSpec ?? null,
        availabilityClass: availability.class,
        createdBy: actorUserId,
      })
      .onConflictDoUpdate({
        target: [productDemands.businessId, productDemands.normalizedKey],
        set: { updatedAt: new Date(), availabilityClass: availability.class },
      })
      .returning({
        id: productDemands.id,
        insertedNew: sql<boolean>`xmax = 0`,
      });
    // DO UPDATE always returns the conflicting-or-inserted row.
    if (!upserted) throw new Error("Demand upsert returned no row.");

    // Opening history row for a brand-new demand (from_status NULL).
    if (upserted.insertedNew) {
      await tx.insert(productDemandStatusHistory).values({
        businessId,
        demandId: upserted.id,
        fromStatus: null,
        toStatus: "new",
        changedBy: actorUserId,
      });
    }

    let demand: typeof productDemands.$inferSelect | undefined = (
      await tx
        .select()
        .from(productDemands)
        .where(eq(productDemands.id, upserted.id))
        .limit(1)
    )[0];

    // Follow merges: a re-recorded name whose row was folded into another
    // demand lands on the survivor.
    if (demand?.mergedIntoId) {
      const [target] = await tx
        .select()
        .from(productDemands)
        .where(eq(productDemands.id, demand.mergedIntoId))
        .limit(1);
      if (target) demand = target;
    }
    if (!demand) throw new Error("Demand row disappeared during aggregation.");

    // Fresh customer interest re-opens rejected/dismissed demands.
    if (demand.status === "rejected" || demand.status === "dismissed") {
      await updateDemandStatusInTx(tx, demand, {
        toStatus: "new",
        changedBy: actorUserId,
        reason: "New customer request received",
      });
      demand.status = "new";
    }

    let inserted = await tx
      .insert(productDemandRequests)
      .values({
        businessId,
        demandId: demand.id,
        locationId,
        customerId: data.customerId ?? null,
        customerName: data.customerName ?? null,
        contactPhone: data.contactPhone ?? null,
        contactEmail: data.contactEmail ?? null,
        quantity: data.quantity,
        estimatedBudget: budget,
        notes: data.notes ?? null,
        interestStatus: data.interestStatus,
        source: data.source,
        recordedBy: actorUserId,
        clientToken: data.clientToken ?? null,
      })
      .onConflictDoNothing({
        target: [productDemandRequests.businessId, productDemandRequests.clientToken],
      })
      .returning();

    if (inserted.length === 0 && data.clientToken) {
      // Lost a replay race — the original request already exists.
      inserted = await tx
        .select()
        .from(productDemandRequests)
        .where(
          and(
            eq(productDemandRequests.businessId, businessId),
            eq(productDemandRequests.clientToken, data.clientToken),
          ),
        )
        .limit(1);
    }
    const request = inserted[0]!;

    const settings = await getOrCreateSettingsInTx(tx, businessId);
    const previousLevel = computeDemandLevel(demand.requestCount, settings);

    await recomputeDemandMetricsInTx(tx, businessId, demand.id);

    const updated = (
      await tx
        .select()
        .from(productDemands)
        .where(eq(productDemands.id, demand.id))
        .limit(1)
    )[0];
    if (!updated) throw new Error("Demand row disappeared after recompute.");

    const newLevel = computeDemandLevel(updated.requestCount, settings);

    // Owner signal (Phase 2): a demand CROSSED into high/very-high — once
    // per level per day (notifyInTx per-day dedupe), opt-out via settings.
    if (newLevel !== previousLevel) {
      await notifyDemandLevelReached(tx, {
        businessId,
        demandId: updated.id,
        demandName: updated.name,
        level: newLevel,
        requestCount: updated.requestCount,
        uniqueCustomers: updated.uniqueCustomerCount,
        enabled: settings.ownerNotificationsEnabled,
      });
    }

    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "demand.request.recorded",
      entityType: "product_demand",
      entityId: demand.id,
      locationId,
      metadata: {
        requestId: request.id,
        aggregated: !upserted.insertedNew,
        name: data.name,
        level: newLevel,
      },
    });

    return {
      request,
      demand: updated,
      aggregated: !upserted.insertedNew,
      level: newLevel,
    };
  });

  return {
    request: toRequestDto(outcome.request),
    demand: toDemandSummary(outcome.demand, outcome.level),
    aggregated: outcome.aggregated,
    replayed: false,
    availability: {
      class: availability.class,
      matched: availability.matched,
      candidates: availability.candidates,
    },
    suggestions,
  };
}

// ---------------------------------------------------------------------------
// Metrics recompute (shared with workflow + later phases)
// ---------------------------------------------------------------------------

export async function recomputeDemandMetricsInTx(
  tx: Tx,
  businessId: number,
  demandId: number,
): Promise<void> {
  const [metrics] = await tx
    .select({
      requestCount: count(),
      uniqueCustomerCount: sql<number>`COUNT(DISTINCT ${productDemandRequests.customerId})`,
      anonymousRequestCount: sql<number>`COUNT(*) FILTER (WHERE ${productDemandRequests.customerId} IS NULL)`,
      totalRequestedQuantity: sql<number>`COALESCE(SUM(${productDemandRequests.quantity}), 0)`,
      confirmedInterestCount: sql<number>`COUNT(*) FILTER (WHERE ${productDemandRequests.interestStatus} IN ('interested', 'wants_notification'))`,
      firstRequestedAt: sql<string | null>`MIN(${productDemandRequests.createdAt})`,
      lastRequestedAt: sql<string | null>`MAX(${productDemandRequests.createdAt})`,
      estimatedBudgetMax: sql<string | null>`MAX(${productDemandRequests.estimatedBudget})`,
    })
    .from(productDemandRequests)
    .where(
      and(
        eq(productDemandRequests.businessId, businessId),
        eq(productDemandRequests.demandId, demandId),
      ),
    );

  await tx
    .update(productDemands)
    .set({
      requestCount: Number(metrics?.requestCount ?? 0),
      uniqueCustomerCount: Number(metrics?.uniqueCustomerCount ?? 0),
      anonymousRequestCount: Number(metrics?.anonymousRequestCount ?? 0),
      totalRequestedQuantity: Number(metrics?.totalRequestedQuantity ?? 0),
      confirmedInterestCount: Number(metrics?.confirmedInterestCount ?? 0),
      estimatedBudgetMax: metrics?.estimatedBudgetMax ?? null,
      firstRequestedAt: metrics?.firstRequestedAt ? new Date(metrics.firstRequestedAt) : null,
      lastRequestedAt: metrics?.lastRequestedAt ? new Date(metrics.lastRequestedAt) : null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(productDemands.id, demandId),
        eq(productDemands.businessId, businessId),
      ),
    );
}

// ---------------------------------------------------------------------------
// List demands (GET /api/product-demands) — server-side pagination
// ---------------------------------------------------------------------------

export async function listDemands(
  businessId: number,
  query: DemandListQuery,
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const settings = await getOrCreateSettings(businessId);
  const conditions = [
    eq(productDemands.businessId, businessId),
    isNull(productDemands.mergedIntoId),
  ];
  if (query.search) {
    conditions.push(ilike(productDemands.name, `%${query.search}%`));
  }
  if (query.status !== "all") {
    conditions.push(eq(productDemands.status, query.status));
  }
  if (query.categoryId) {
    conditions.push(eq(productDemands.categoryId, query.categoryId));
  }
  if (query.brandId) {
    conditions.push(eq(productDemands.brandId, query.brandId));
  }
  if (query.availability !== "all") {
    conditions.push(eq(productDemands.availabilityClass, query.availability));
  }
  if (query.dateFrom) {
    conditions.push(
      sql`${productDemands.lastRequestedAt} >= ${query.dateFrom}::date`,
    );
  }
  if (query.dateTo) {
    conditions.push(
      sql`${productDemands.lastRequestedAt} < (${query.dateTo}::date + INTERVAL '1 day')`,
    );
  }
  if (query.level !== "all") {
    // Level is computed from thresholds at read time — mirror
    // computeDemandLevel in SQL so the filter matches what rows display.
    conditions.push(
      sql`CASE
        WHEN ${productDemands.requestCount} >= ${settings.veryHighThreshold} THEN 'very_high'
        WHEN ${productDemands.requestCount} >= ${settings.highThreshold} THEN 'high'
        WHEN ${productDemands.requestCount} >= ${settings.potentialThreshold} THEN 'potential'
        ELSE 'new'
      END = ${query.level}`,
    );
  }
  const where = and(...conditions);

  const orderBy =
    query.sortBy === "request_count"
      ? desc(productDemands.requestCount)
      : query.sortBy === "quantity"
        ? desc(productDemands.totalRequestedQuantity)
        : desc(productDemands.lastRequestedAt);

  const rows = await db
    .select({
      id: productDemands.id,
      name: productDemands.name,
      status: productDemands.status,
      availabilityClass: productDemands.availabilityClass,
      categoryId: productDemands.categoryId,
      categoryName: categories.name,
      brandId: productDemands.brandId,
      brandName: brands.name,
      modelSpec: productDemands.modelSpec,
      productId: productDemands.productId,
      variantId: productDemands.variantId,
      requestCount: productDemands.requestCount,
      uniqueCustomerCount: productDemands.uniqueCustomerCount,
      anonymousRequestCount: productDemands.anonymousRequestCount,
      totalRequestedQuantity: productDemands.totalRequestedQuantity,
      confirmedInterestCount: productDemands.confirmedInterestCount,
      estimatedBudgetMax: productDemands.estimatedBudgetMax,
      firstRequestedAt: productDemands.firstRequestedAt,
      lastRequestedAt: productDemands.lastRequestedAt,
      locationsCount: sql<number>`(
        SELECT COUNT(DISTINCT r.location_id)
        FROM product_demand_requests r
        WHERE r.demand_id = ${productDemands.id}
      )`,
      // Phase 6 trend read: trailing 14d vs prior 14d (bounded — one page
      // of rows per query, correlated by the (demand_id, created_at) index).
      ...trendCountsSql(productDemands.id),
    })
    .from(productDemands)
    .leftJoin(
      categories,
      and(
        eq(categories.id, productDemands.categoryId),
        eq(categories.businessId, productDemands.businessId),
      ),
    )
    .leftJoin(
      brands,
      and(
        eq(brands.id, productDemands.brandId),
        eq(brands.businessId, productDemands.businessId),
      ),
    )
    .where(where)
    .orderBy(orderBy)
    .limit(query.pageSize)
    .offset((query.page - 1) * query.pageSize);

  const [totalRow] = await db
    .select({ total: count() })
    .from(productDemands)
    .where(where);

  return {
    rows: rows.map((row) => ({
      ...row,
      locationsCount: Number(row.locationsCount),
      estimatedBudgetMax: toNumberOrNull(row.estimatedBudgetMax),
      firstRequestedAt: toDateOrIso(row.firstRequestedAt),
      lastRequestedAt: toDateOrIso(row.lastRequestedAt),
      level: computeDemandLevel(row.requestCount, settings),
      trend: computeDemandTrend(Number(row.recent), Number(row.prior)),
    })),
    total: Number(totalRow?.total ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Dashboard stats (GET /api/product-demands/dashboard)
// ---------------------------------------------------------------------------

export async function getDashboardStats(businessId: number) {
  const settings = await getOrCreateSettings(businessId);
  const scope = and(
    eq(productDemands.businessId, businessId),
    isNull(productDemands.mergedIntoId),
  );

  const [agg] = await db
    .select({
      totalDemands: count(),
      totalRequests: sql<number>`COALESCE(SUM(${productDemands.requestCount}), 0)`,
      totalPotentialQuantity: sql<number>`COALESCE(SUM(${productDemands.totalRequestedQuantity}), 0)`,
      awaitingReview: sql<number>`COUNT(*) FILTER (WHERE ${productDemands.status} IN ('new', 'under_review'))`,
      approved: sql<number>`COUNT(*) FILTER (WHERE ${productDemands.status} = 'approved')`,
      ordered: sql<number>`COUNT(*) FILTER (WHERE ${productDemands.status} = 'ordered')`,
      partiallyReceived: sql<number>`COUNT(*) FILTER (WHERE ${productDemands.status} = 'partially_received')`,
      available: sql<number>`COUNT(*) FILTER (WHERE ${productDemands.status} = 'available')`,
    })
    .from(productDemands)
    .where(scope);

  const [highAgg] = await db
    .select({ highDemand: count() })
    .from(productDemands)
    .where(
      and(
        scope,
        sql`${productDemands.requestCount} >= ${settings.highThreshold}`,
      ),
    );

  // Accurate unique customers across all live demands (a customer may
  // appear under several demands).
  const [customerAgg] = await db
    .select({ uniqueCustomers: sql<number>`COUNT(DISTINCT ${productDemandRequests.customerId})` })
    .from(productDemandRequests)
    .innerJoin(
      productDemands,
      and(
        eq(productDemands.id, productDemandRequests.demandId),
        eq(productDemands.businessId, businessId),
        isNull(productDemands.mergedIntoId),
      ),
    );

  return {
    totalDemands: Number(agg?.totalDemands ?? 0),
    totalRequests: Number(agg?.totalRequests ?? 0),
    totalPotentialQuantity: Number(agg?.totalPotentialQuantity ?? 0),
    uniqueCustomers: Number(customerAgg?.uniqueCustomers ?? 0),
    highDemand: Number(highAgg?.highDemand ?? 0),
    awaitingReview: Number(agg?.awaitingReview ?? 0),
    approved: Number(agg?.approved ?? 0),
    ordered: Number(agg?.ordered ?? 0),
    partiallyReceived: Number(agg?.partiallyReceived ?? 0),
    available: Number(agg?.available ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Demand detail (GET /api/product-demands/:id)
// ---------------------------------------------------------------------------

export interface DemandDetailResult {
  demand: ReturnType<typeof toDemandSummary>;
  requests: Record<string, unknown>[];
  requestsTotal: number;
  history: Record<string, unknown>[];
  /** Per-location stock for the linked variant (null when unlinked). */
  stockByLocation: { locationId: number; locationName: string; quantity: number }[] | null;
  /** Phase 6 read: trailing 14d vs prior 14d request direction. */
  trend: import("./demand.service.js").DemandTrend;
  /** Advisory purchase inputs (null until a variant is linked). */
  purchaseSuggestion: Awaited<ReturnType<typeof buildPurchaseSuggestion>> | null;
  /** Derived received-price history per supplier (null until linked). */
  supplierHints: Awaited<ReturnType<typeof fetchSupplierHints>> | null;
  /** The PO created from this demand, when present. */
  linkedPurchase: Awaited<ReturnType<typeof fetchLinkedPurchase>>;
}

export async function getDemandDetail(
  businessId: number,
  demandId: number,
): Promise<DemandDetailResult> {
  const [demand] = await db
    .select()
    .from(productDemands)
    .where(
      and(
        eq(productDemands.id, demandId),
        eq(productDemands.businessId, businessId),
      ),
    )
    .limit(1);
  if (!demand) {
    throw new NotFoundError("Demand not found.");
  }
  const settings = await getOrCreateSettings(businessId);

  const requests = await db
    .select({
      id: productDemandRequests.id,
      quantity: productDemandRequests.quantity,
      customerId: productDemandRequests.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
      anonymousName: productDemandRequests.customerName,
      contactPhone: productDemandRequests.contactPhone,
      estimatedBudget: productDemandRequests.estimatedBudget,
      notes: productDemandRequests.notes,
      interestStatus: productDemandRequests.interestStatus,
      source: productDemandRequests.source,
      notificationSentAt: productDemandRequests.notificationSentAt,
      locationId: productDemandRequests.locationId,
      locationName: locations.name,
      recordedByName: users.fullName,
      createdAt: productDemandRequests.createdAt,
    })
    .from(productDemandRequests)
    .leftJoin(
      customers,
      and(
        eq(customers.id, productDemandRequests.customerId),
        eq(customers.businessId, businessId),
      ),
    )
    .leftJoin(
      locations,
      and(
        eq(locations.id, productDemandRequests.locationId),
        eq(locations.businessId, businessId),
      ),
    )
    .innerJoin(users, eq(users.id, productDemandRequests.recordedBy))
    .where(
      and(
        eq(productDemandRequests.businessId, businessId),
        eq(productDemandRequests.demandId, demandId),
      ),
    )
    .orderBy(desc(productDemandRequests.createdAt))
    .limit(50);

  const [requestsTotalRow] = await db
    .select({ total: count() })
    .from(productDemandRequests)
    .where(
      and(
        eq(productDemandRequests.businessId, businessId),
        eq(productDemandRequests.demandId, demandId),
      ),
    );

  const history = await db
    .select({
      id: productDemandStatusHistory.id,
      fromStatus: productDemandStatusHistory.fromStatus,
      toStatus: productDemandStatusHistory.toStatus,
      reason: productDemandStatusHistory.reason,
      changedByName: users.fullName,
      createdAt: productDemandStatusHistory.createdAt,
    })
    .from(productDemandStatusHistory)
    .leftJoin(users, eq(users.id, productDemandStatusHistory.changedBy))
    .where(
      and(
        eq(productDemandStatusHistory.businessId, businessId),
        eq(productDemandStatusHistory.demandId, demandId),
      ),
    )
    .orderBy(desc(productDemandStatusHistory.createdAt))
    .limit(30);

  // Live stock for the linked product: variant id wins, else the product's
  // default variant (a linked product always has one).
  let stockByLocation: DemandDetailResult["stockByLocation"] = null;
  let variantId = demand.variantId;
  if (!variantId && demand.productId) {
    const [defaultVariant] = await db
      .select({ id: productVariants.id })
      .from(productVariants)
      .where(
        and(
          eq(productVariants.businessId, businessId),
          eq(productVariants.productId, demand.productId),
          eq(productVariants.isDefault, true),
        ),
      )
      .limit(1);
    variantId = defaultVariant?.id ?? null;
  }
  if (variantId) {
    const stockRows = await db
      .select({
        locationId: locations.id,
        locationName: locations.name,
        quantity: inventoryStock.quantity,
      })
      .from(inventoryStock)
      .innerJoin(
        locations,
        and(
          eq(locations.id, inventoryStock.locationId),
          eq(locations.businessId, businessId),
        ),
      )
      .where(
        and(
          eq(inventoryStock.businessId, businessId),
          eq(inventoryStock.variantId, variantId),
        ),
      );
    stockByLocation = stockRows.map((row) => ({
      locationId: row.locationId,
      locationName: row.locationName,
      quantity: Number(row.quantity),
    }));
  }

  // Phase 3 additions — all advisory/read-only, none of them order anything.
  const purchaseSuggestion = variantId
    ? await buildPurchaseSuggestion(businessId, demandId, variantId)
    : null;
  const supplierHints = variantId
    ? await fetchSupplierHints(businessId, variantId)
    : null;
  const linkedPurchase = demand.linkedPurchaseId
    ? await fetchLinkedPurchase(businessId, demand.linkedPurchaseId)
    : null;

  return {
    demand: toDemandSummary(demand, computeDemandLevel(demand.requestCount, settings)),
    requests: requests.map((row) => ({
      ...row,
      estimatedBudget: toNumberOrNull(row.estimatedBudget),
      createdAt: toDateOrIso(row.createdAt),
      notificationSentAt: toDateOrIso(row.notificationSentAt),
    })),
    requestsTotal: Number(requestsTotalRow?.total ?? 0),
    history: history.map((row) => ({ ...row, createdAt: toDateOrIso(row.createdAt) })),
    stockByLocation,
    trend: computeDemandTrend(
      Number(
        (
          await db.execute(sql`
            SELECT COUNT(*)::int AS n FROM product_demand_requests
            WHERE demand_id = ${demandId} AND created_at >= now() - INTERVAL '14 days'
          `)
        ).rows[0]?.n ?? 0,
      ),
      Number(
        (
          await db.execute(sql`
            SELECT COUNT(*)::int AS n FROM product_demand_requests
            WHERE demand_id = ${demandId}
              AND created_at >= now() - INTERVAL '28 days'
              AND created_at < now() - INTERVAL '14 days'
          `)
        ).rows[0]?.n ?? 0,
      ),
    ),
    purchaseSuggestion,
    supplierHints,
    linkedPurchase,
  };
}

// ---------------------------------------------------------------------------
// Autocomplete of previously requested names (GET …/suggest)
// ---------------------------------------------------------------------------

export async function suggestDemandNames(
  businessId: number,
  q: string,
  limit: number,
): Promise<ReturnType<typeof rankCandidates>> {
  const tokens = nameTokens(q);
  if (tokens.length === 0) return [];
  const candidates = await db
    .select({
      id: productDemands.id,
      name: productDemands.name,
      status: productDemands.status,
      requestCount: productDemands.requestCount,
    })
    .from(productDemands)
    .where(
      and(
        eq(productDemands.businessId, businessId),
        isNull(productDemands.mergedIntoId),
        or(...tokens.map((token) => ilike(productDemands.name, `%${token}%`))),
      ),
    )
    .orderBy(desc(productDemands.lastRequestedAt))
    .limit(50);
  return rankCandidates(q, candidates, limit);
}

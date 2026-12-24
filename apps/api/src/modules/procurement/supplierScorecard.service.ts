import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { supplierScoreSettings, supplierScoreSnapshots, type ScoreWeights } from "../../db/schema/supplierPerformance.js";
import { supplierCommercialTerms } from "../../db/schema/supplierCatalog.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { recordAuditInTx, type DbLike } from "../../services/audit.js";
import { ConflictError, BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { addCalendarDays, rate, readSupplierDelivery, type PerformanceScope, type PerformancePeriod } from "./supplierDelivery.service.js";

const RULES_VERSION = 1;
export const DEFAULT_SCORE_SETTINGS = {
  revision: 0,
  weights: { pricing: 25, delivery: 25, quality: 20, fulfillment: 20, commercial: 10 } satisfies ScoreWeights,
  lateToleranceDays: 0,
  targetPaymentDays: 30,
  targetAdvancePercent: 20,
};
type Settings = typeof DEFAULT_SCORE_SETTINGS;
type PeriodInput = { from?: string | undefined; to?: string | undefined };
type PerformanceActor = PerformanceScope & { actorUserId: number };
type Dimension = keyof ScoreWeights;
type Metric = { score: number | null; samples: number; minimum: number; basis: string };

export async function readScoreSettings(tx: DbLike, businessId: number): Promise<Settings> {
  const [row] = await tx.select().from(supplierScoreSettings).where(eq(supplierScoreSettings.businessId, businessId));
  if (!row) return DEFAULT_SCORE_SETTINGS;
  const { revision, weights, lateToleranceDays, targetPaymentDays, targetAdvancePercent } = row;
  return { revision, weights, lateToleranceDays, targetPaymentDays, targetAdvancePercent };
}

export async function saveScoreSettings(businessId: number, locationId: number, actorUserId: number,
  input: Omit<Settings, "revision"> & { expectedRevision: number }) {
  const { expectedRevision, ...settings } = input;
  return db.transaction(async (tx) => {
    const [saved] = expectedRevision === 0
      ? await tx.insert(supplierScoreSettings).values({ businessId, revision: 1, ...settings }).onConflictDoNothing().returning()
      : await tx.update(supplierScoreSettings).set({ ...settings, revision: expectedRevision + 1, updatedAt: new Date() })
        .where(and(eq(supplierScoreSettings.businessId, businessId), eq(supplierScoreSettings.revision, expectedRevision))).returning();
    if (!saved) throw new ConflictError("Scorecard settings changed. Reload them before saving.");
    await recordAuditInTx(tx, { businessId, locationId, actorUserId, entityType: "supplier_score_settings",
      entityId: businessId, action: "supplier.score_settings.saved", metadata: { revision: saved.revision, ...settings } });
    return { ...settings, revision: saved.revision };
  });
}

async function resolvePeriod(tx: DbLike, businessId: number, input: PeriodInput): Promise<PerformancePeriod> {
  const { rows } = await tx.execute<{ today: string }>(sql`
    SELECT (now() AT TIME ZONE timezone)::date::text AS today FROM businesses WHERE id = ${businessId}
  `);
  const today = rows[0]!.today;
  const to = input.to ?? today;
  const from = input.from ?? addCalendarDays(to, -89);
  if (to > today || from > to || from < addCalendarDays(to, -365)) {
    throw new BadRequestError("Select a period of up to 366 days ending today or earlier.");
  }
  return { today, from, to };
}

export async function readQuality(tx: DbLike, scope: PerformanceScope, period: PerformancePeriod) {
  const { businessId, locationId, supplierId } = scope;
  const { from, to } = period;
  const { rows } = await tx.execute<{
    variantId: number; name: string; sku: string; unit: string | null; receipts: number; reviewedReceipts: number;
    attributableReceipts: number; delivered: number; inspected: number; supplierDefects: number;
    otherDefects: number; unattributedDefects: number;
  }>(sql`
    SELECT r.variant_id AS "variantId", p.name, v.sku, u.name AS unit, COUNT(*)::int AS receipts,
      COUNT(q.id)::int AS "reviewedReceipts",
      COUNT(q.id) FILTER (WHERE q.inspected_quantity > q.unattributed_defects)::int AS "attributableReceipts",
      SUM(r.delivered_quantity)::float8 AS delivered,
      COALESCE(SUM(q.inspected_quantity), 0)::float8 AS inspected,
      COALESCE(SUM(q.supplier_defects), 0)::float8 AS "supplierDefects",
      COALESCE(SUM(q.other_defects), 0)::float8 AS "otherDefects",
      COALESCE(SUM(q.unattributed_defects), 0)::float8 AS "unattributedDefects"
    FROM purchase_receiving_records r
    JOIN purchases po ON po.id=r.purchase_id AND po.business_id=r.business_id AND po.supplier_id=${supplierId}
    JOIN businesses biz ON biz.id=r.business_id
    JOIN product_variants v ON v.id=r.variant_id AND v.business_id=r.business_id
    JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    LEFT JOIN units u ON u.id=p.unit_id AND u.business_id=p.business_id
    LEFT JOIN LATERAL (
      SELECT * FROM supplier_quality_reviews review WHERE review.business_id=r.business_id AND review.receipt_id=r.id
      ORDER BY review.revision DESC LIMIT 1
    ) q ON true
    WHERE r.business_id=${businessId} AND r.location_id=${locationId}
      AND r.created_at >= (${from}::date::timestamp AT TIME ZONE biz.timezone)
      AND r.created_at < least(statement_timestamp(), (${to}::date+1)::timestamp AT TIME ZONE biz.timezone)
      AND r.delivered_quantity > 0 AND r.delivered_quantity < 'Infinity'::numeric
    GROUP BY r.variant_id,p.name,v.sku,u.name
    ORDER BY p.name,v.sku,r.variant_id
  `);
  const variants = rows.map((row) => ({
    ...row, inspectionCoverage: rate(row.inspected, row.delivered),
    defectRate: rate(row.supplierDefects, row.inspected - row.unattributedDefects),
  }));
  const receipts = variants.reduce((total, row) => total + row.receipts, 0);
  const reviewed = variants.reduce((total, row) => total + row.reviewedReceipts, 0);
  const samples = variants.reduce((total, row) => total + row.attributableReceipts, 0);
  const rates = variants.flatMap((row) => row.defectRate ?? []);
  return {
    receipts, reviewedReceipts: reviewed, attributableReceipts: samples, receiptCoverage: rate(reviewed, receipts),
    attributionCoverage: rate(samples, receipts),
    meanVariantDefectRate: rates.length ? roundMoney(rates.reduce((sum, value) => sum + value, 0) / rates.length) : null,
    variantCount: variants.length, variants: variants.slice(0, 50),
  };
}

async function readPricing(tx: DbLike, scope: PerformanceScope, period: PerformancePeriod) {
  const { businessId, locationId, supplierId } = scope;
  const { rows } = await tx.execute<{
    variantId: number; sku: string; name: string; currency: string; supplierAverage: number; benchmark: number; samples: number; peers: number; score: number;
  }>(sql`
    WITH targets AS (
      SELECT DISTINCT r.variant_id FROM purchase_receiving_records r
      JOIN purchases p ON p.id=r.purchase_id AND p.business_id=r.business_id AND p.supplier_id=${supplierId}
      WHERE r.business_id=${businessId} AND r.location_id=${locationId} AND r.accepted_quantity > 0 AND r.currency IS NOT NULL
    ), costs AS (
      SELECT p.supplier_id, r.variant_id, r.currency, COUNT(DISTINCT r.id)::int AS samples,
        SUM(b.quantity_received::numeric*b.landed_cost_per_unit)/NULLIF(SUM(b.quantity_received::numeric),0) AS cost
      FROM targets t JOIN purchase_receiving_records r ON r.variant_id=t.variant_id
      JOIN businesses biz ON biz.id=r.business_id
      JOIN purchases p ON p.id=r.purchase_id AND p.business_id=r.business_id
      JOIN landed_costs lc ON lc.purchase_id=p.id AND lc.business_id=p.business_id AND lc.location_id=r.location_id
        AND lc.status IN ('posted','adjusted') AND lc.pending_allocation_amount=0 AND lc.currency=r.currency
      JOIN inventory_batches b ON b.business_id=r.business_id AND b.location_id=r.location_id AND b.receiving_record_id=r.id
      WHERE r.business_id=${businessId} AND r.location_id=${locationId} AND p.supplier_id IS NOT NULL
        AND r.currency IS NOT NULL AND r.accepted_quantity > 0
        AND r.created_at >= (${period.from}::date::timestamp AT TIME ZONE biz.timezone)
        AND r.created_at < least(statement_timestamp(), (${period.to}::date+1)::timestamp AT TIME ZONE biz.timezone)
        AND b.quantity_received > 0 AND b.quantity_received < 'Infinity'::float8
        AND b.landed_cost_per_unit >= 0 AND b.landed_cost_per_unit < 'Infinity'::numeric
      GROUP BY p.supplier_id,r.variant_id,r.currency
    )
    SELECT own.variant_id AS "variantId", v.sku, p.name, own.currency, own.samples,
      ROUND(own.cost,6)::float8 AS "supplierAverage", ROUND(MIN(peer.cost),6)::float8 AS benchmark, COUNT(*)::int AS peers,
      (CASE WHEN own.cost = 0 THEN 100 ELSE least(100, 100*MIN(peer.cost)/own.cost) END)::float8 AS score
    FROM costs own JOIN costs peer ON peer.variant_id=own.variant_id AND peer.currency=own.currency AND peer.supplier_id<>own.supplier_id
    JOIN product_variants v ON v.id=own.variant_id AND v.business_id=${businessId}
    JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    WHERE own.supplier_id=${supplierId}
    GROUP BY own.variant_id,v.sku,p.name,own.currency,own.samples,own.cost
    ORDER BY p.name,v.sku,own.currency,own.variant_id
  `);
  return {
    samples: rows.reduce((count, row) => count + row.samples, 0),
    score: rows.length ? roundMoney(rows.reduce((sum, row) => sum + row.score, 0) / rows.length) : null,
    comparableGroups: rows.length,
    variants: rows.slice(0, 50).map((row) => ({ ...row, score: roundMoney(row.score) })),
  };
}

function commercialMetric(terms: { paymentTermDays: number | null; advancePaymentPercent: number | null } | undefined, settings: Settings) {
  const paymentTermDays = terms?.paymentTermDays ?? null;
  const advancePaymentPercent = terms?.advancePaymentPercent ?? null;
  const paymentScore = paymentTermDays === null ? null : Math.min(100, paymentTermDays * 100 / settings.targetPaymentDays);
  const advanceScore = advancePaymentPercent === null ? null : advancePaymentPercent === 0
    ? 100 : Math.min(100, settings.targetAdvancePercent * 100 / advancePaymentPercent);
  return { paymentTermDays, advancePaymentPercent,
    paymentScore: paymentScore === null ? null : roundMoney(paymentScore), advanceScore: advanceScore === null ? null : roundMoney(advanceScore),
    score: paymentScore === null || advanceScore === null ? null : roundMoney((paymentScore + advanceScore) / 2) };
}

export function calculateSupplierScore(settings: Settings, metrics: Record<Dimension, Metric>, attributionCoverage: number | null) {
  const dimensions = (Object.keys(settings.weights) as Dimension[]).map((key) => {
    const metric = metrics[key];
    const weight = settings.weights[key];
    const usable = weight > 0 && metric.score !== null && metric.samples >= metric.minimum;
    return { key, ...metric, weight, usable };
  });
  const coverage = dimensions.reduce((sum, dim) => sum + (dim.usable ? dim.weight : 0), 0);
  const score = coverage >= 60 ? roundMoney(dimensions.reduce((sum, dim) =>
    sum + (dim.usable ? dim.score! * dim.weight : 0), 0) / coverage) : null;
  const confidentDimensions = dimensions.filter((dim) => dim.usable);
  const established = coverage >= 80 && confidentDimensions.every((dim) => dim.key === "commercial" || dim.samples >= 10) &&
    (!confidentDimensions.some((dim) => dim.key === "quality") || (attributionCoverage ?? 0) >= 50);
  return {
    score, coverage,
    confidence: score === null ? "insufficient" as const : established ? "established" as const : "preliminary" as const,
    classification: score === null ? null : score >= 90 ? "excellent" : score >= 75 ? "good" : score >= 60 ? "acceptable" : score >= 40 ? "improve" : "review",
    dimensions: dimensions.map((dim) => ({ ...dim, effectiveWeight: dim.usable ? roundMoney(dim.weight * 100 / coverage) : 0,
      contribution: score !== null && dim.usable ? roundMoney(dim.score! * dim.weight / coverage) : null })),
  };
}

async function calculateReport(tx: DbLike, scope: PerformanceScope, requestedPeriod: PeriodInput) {
  const { businessId, supplierId } = scope;
  const [supplier] = await tx.select({ id: suppliers.id }).from(suppliers)
    .where(and(eq(suppliers.id, supplierId), eq(suppliers.businessId, businessId)));
  if (!supplier) throw new NotFoundError("Supplier not found.");
  const period = await resolvePeriod(tx, businessId, requestedPeriod);
  const settings = await readScoreSettings(tx, businessId);
  const delivery = await readSupplierDelivery(tx, scope, period, settings.lateToleranceDays);
  const quality = await readQuality(tx, scope, period);
  const pricing = await readPricing(tx, scope, period);
  const [terms] = await tx.select({ paymentTermDays: supplierCommercialTerms.paymentTermDays, advancePaymentPercent: supplierCommercialTerms.advancePaymentPercent })
    .from(supplierCommercialTerms).where(and(eq(supplierCommercialTerms.businessId, businessId), eq(supplierCommercialTerms.supplierId, supplierId)));
  const commercial = commercialMetric(terms, settings);
  const score = calculateSupplierScore(settings, {
    pricing: { score: pricing.score, samples: pricing.samples, minimum: 3, basis: "The cheapest peer's average divided by this supplier's average, capped at 100% and averaged across matched variants and currencies. Uses currently posted landed costs for receipts in the period." },
    delivery: { score: delivery.onTimeRate, samples: delivery.eligibleCompleted, minimum: 3, basis: "Closed eligible orders physically delivered in full by the original promise plus tolerance." },
    quality: { score: quality.meanVariantDefectRate === null ? null : roundMoney(100 - quality.meanVariantDefectRate),
      samples: quality.attributableReceipts, minimum: 3, basis: "100 minus the mean verified supplier defect rate across reviewed variants. Unattributed defective units are excluded from the denominator." },
    fulfillment: { score: delivery.meanFillRate, samples: delivery.fulfillmentSamples, minimum: 3, basis: "Mean of closed orders' line fill rates. Accepted units are capped on each line to prevent over-delivery from masking shortages." },
    commercial: { score: commercial.score, samples: commercial.score === null ? 0 : 1, minimum: 1, basis: "Equal weight for payment days and advance percentage against the configured targets." },
  }, quality.attributionCoverage);
  return { rulesVersion: RULES_VERSION, period, settings, delivery, quality, pricing, commercial, score };
}

function snapshotFilter(scope: PerformanceScope) {
  return and(eq(supplierScoreSnapshots.businessId, scope.businessId),
    eq(supplierScoreSnapshots.supplierId, scope.supplierId), eq(supplierScoreSnapshots.locationId, scope.locationId));
}

export function getSupplierPerformance(scope: PerformanceScope, requestedPeriod: PeriodInput) {
  return db.transaction(async (tx) => {
    const report = await calculateReport(tx, scope, requestedPeriod);
    const snapshots = await tx.select().from(supplierScoreSnapshots).where(snapshotFilter(scope)).orderBy(desc(supplierScoreSnapshots.id)).limit(12);
    return { ...report, snapshots: snapshots.map(({ id, periodFrom, periodTo, capturedOn, rulesVersion, settingsRevision, evidence }) => ({
      id, periodFrom, periodTo, capturedOn, rulesVersion, settingsRevision,
      score: evidence.score as ReturnType<typeof calculateSupplierScore>,
      outdated: rulesVersion !== RULES_VERSION || settingsRevision !== report.settings.revision || capturedOn < addCalendarDays(report.period.today, -30),
    })) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function captureSupplierScore(scope: PerformanceActor, requestedPeriod: PeriodInput) {
  return db.transaction(async (tx) => {
    // Requests for the same supplier serialize before reading the report.
    // The unique key also covers retries on a different API instance.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(483117, ${scope.supplierId})`);
    const report = await calculateReport(tx, scope, requestedPeriod);
    const { period, settings, rulesVersion, delivery, quality, pricing, commercial, score } = report;
    const { recentOrders: _orders, ...deliverySummary } = delivery;
    const [snapshot] = await tx.insert(supplierScoreSnapshots).values({
      businessId: scope.businessId, supplierId: scope.supplierId, locationId: scope.locationId, periodFrom: period.from,
      periodTo: period.to, capturedOn: period.today, rulesVersion, settingsRevision: settings.revision, capturedBy: scope.actorUserId,
      evidence: { settings, delivery: deliverySummary, quality, pricing, commercial, score },
    }).onConflictDoNothing().returning({ id: supplierScoreSnapshots.id });
    if (!snapshot) {
      const [existing] = await tx.select({ id: supplierScoreSnapshots.id }).from(supplierScoreSnapshots)
        .where(and(snapshotFilter(scope), eq(supplierScoreSnapshots.periodFrom, period.from), eq(supplierScoreSnapshots.periodTo, period.to),
          eq(supplierScoreSnapshots.capturedOn, period.today), eq(supplierScoreSnapshots.rulesVersion, rulesVersion),
          eq(supplierScoreSnapshots.settingsRevision, settings.revision)));
      return { id: existing!.id, replayed: true };
    }
    await recordAuditInTx(tx, { businessId: scope.businessId, locationId: scope.locationId, actorUserId: scope.actorUserId,
      entityType: "supplier_score", entityId: snapshot.id, action: "supplier.score.captured", metadata: { supplierId: scope.supplierId } });
    return { id: snapshot.id, replayed: false };
  });
}

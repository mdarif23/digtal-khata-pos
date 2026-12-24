import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { notifyInTx } from "../../services/notifications.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { amountToMicros, microsToAmount } from "../landed-cost/landed-cost.money.js";
import { factorToMicros } from "../uom/uom.money.js";
import { addCalendarDays } from "./supplierDelivery.service.js";
import { catalogId, offerQuantity } from "./supplierCatalog.schema.js";
import { compareSupplierBaskets } from "./supplierComparison.service.js";
import type { IntelligenceScope } from "./procurementIntelligence.dashboard.js";

const lineSchema = z.strictObject({ variantId: catalogId, quantity: offerQuantity.refine((value) => factorToMicros(value) % 1000n === 0n, "Use up to three quantity decimal places.") });
export const opportunityInput = z.strictObject({
  currentSupplierId: catalogId,
  requiredBy: z.iso.date().nullable().default(null),
  lines: z.array(lineSchema).min(1).max(4)
    .refine((lines) => new Set(lines.map(({ variantId }) => variantId)).size === lines.length, "Select each variant once."),
});
export type OpportunityInput = z.output<typeof opportunityInput>;
type BasketSupplier = Awaited<ReturnType<typeof compareSupplierBaskets>>["suppliers"][number];

function scenarioIssues(supplier: BasketSupplier, today: string, requiredBy: string | null) {
  const issues = [...supplier.issues, ...supplier.lines.flatMap((line) => line.issues)];
  if (supplier.estimatedLandedTotal === null) issues.push("A complete landed estimate is unavailable.");
  if (!supplier.locationVerified) issues.push("Service at this branch is unconfirmed.");
  if (supplier.lines.some((line) => line.availability !== "available" || !line.availabilityCheckedOn ||
    line.availabilityCheckedOn < addCalendarDays(today, -7) || line.availabilityCheckedOn > today)) {
    issues.push("Availability was not recorded within seven days.");
  }
  if (supplier.lines.some((line) => !line.offers.find((offer) => offer.offerId === line.selectedOfferId)?.validThrough)) {
    issues.push("A current quotation with an explicit validity date is required.");
  }
  if (requiredBy && supplier.lines.some(({ leadTimeDays }) => leadTimeDays === null || addCalendarDays(today, leadTimeDays) > requiredBy)) {
    issues.push("An estimated delivery misses the required date or is unknown.");
  }
  return [...new Set(issues)];
}

export const compareSavingsOpportunities = (scope: IntelligenceScope, input: OpportunityInput) => db.transaction(async (tx) => {
  const compare = (lines: OpportunityInput["lines"]) => compareSupplierBaskets(scope, { lines, method: "value", adjustments: [] }, tx);
  const basket = await compare(input.lines);
  const evidence = await tx.execute<{ supplierId: number; paymentDays: number | null; scoreDate: string | null; qualityScore: number | null; eligibleDeliveryOrders: number | null; onTime: number | null }>(sql`
      SELECT suppliers.id AS "supplierId",t.payment_term_days AS "paymentDays",score.captured_on::text AS "scoreDate",
        (score.evidence#>>'{delivery,eligibleCompleted}')::int AS "eligibleDeliveryOrders",
        (score.evidence#>>'{delivery,onTimeRate}')::float8 AS "onTime",
        quality.score AS "qualityScore"
      FROM suppliers LEFT JOIN supplier_commercial_terms t ON t.supplier_id=suppliers.id AND t.business_id=suppliers.business_id
      LEFT JOIN LATERAL (
        SELECT ss.captured_on,ss.evidence FROM supplier_score_snapshots ss
        WHERE ss.business_id=suppliers.business_id AND ss.location_id=${scope.locationId} AND ss.supplier_id=suppliers.id
          AND ss.captured_on BETWEEN ${basket.today}::date-30 AND ${basket.today}::date ORDER BY ss.id DESC LIMIT 1
      ) score ON true
      LEFT JOIN LATERAL (
        SELECT (dimension->>'score')::float8 AS score
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(score.evidence#>'{score,dimensions}')='array'
          THEN score.evidence#>'{score,dimensions}' ELSE '[]'::jsonb END) dimension
        WHERE dimension->>'key'='quality' AND dimension->>'usable'='true' LIMIT 1
      ) quality ON true
      WHERE suppliers.business_id=${scope.businessId} AND suppliers.id=ANY(${sql.param(basket.suppliers.map(({ supplierId }) => supplierId))}::int[])
    `);
  const separate: Awaited<ReturnType<typeof compare>>[] = [];
  if (input.lines.length > 1) {
    for (const line of input.lines) separate.push(await compare([line]));
  }
  const suppliers = basket.suppliers.map((supplier) => {
    const issues = scenarioIssues(supplier, basket.today, input.requiredBy);
    const singleOrders = separate.map((single) => single.suppliers.find(({ supplierId }) => supplierId === supplier.supplierId));
    const allSingleOrdersEligible = singleOrders.length > 1 && singleOrders.every((row) =>
      row && scenarioIssues(row, basket.today, input.requiredBy).length === 0);
    const separateTotal = allSingleOrdersEligible ? singleOrders.reduce((sum, row) => sum + amountToMicros(row!.estimatedLandedTotal!), 0n) : null;
    const combinedTotal = supplier.estimatedLandedTotal === null ? null : amountToMicros(supplier.estimatedLandedTotal);
    const potential = issues.length === 0 && separateTotal !== null && combinedTotal !== null && separateTotal > combinedTotal
      ? { separate: microsToAmount(separateTotal), combined: microsToAmount(combinedTotal), saving: microsToAmount(separateTotal - combinedTotal) }
      : null;
    const selected = supplier.lines.map((line) => ({ line, offer: line.offers.find((offer) => offer.offerId === line.selectedOfferId) }));
    const validThrough = selected.flatMap(({ offer }) => offer?.validThrough ?? []).sort()[0] ?? null;
    return {
      supplierId: supplier.supplierId, supplierName: supplier.supplierName, issues, landed: supplier.estimatedLandedTotal,
      freight: supplier.deliveryFee, validThrough, consolidation: potential,
      deliveryDays: supplier.lines.every(({ leadTimeDays }) => leadTimeDays !== null)
        ? Math.max(...supplier.lines.map(({ leadTimeDays }) => leadTimeDays!)) : null,
      commercial: evidence.rows.find(({ supplierId }) => supplierId === supplier.supplierId) ?? null,
      lines: selected.map(({ line, offer }) => ({ variantId: line.variantId, quantity: line.quantity,
        unitName: offer?.unitName ?? null, quotedUnitPrice: offer?.unitPrice ?? null, enteredQuantity: offer?.enteredQuantity ?? null,
        tierMinimum: offer?.tierMinimum ?? null, availabilityCheckedOn: line.availabilityCheckedOn })),
    };
  });
  const current = suppliers.find(({ supplierId }) => supplierId === input.currentSupplierId) ?? null;
  const baseline = current && current.issues.length === 0 && current.landed !== null ? amountToMicros(current.landed) : null;
  return {
    currency: basket.currency, today: basket.today, variants: basket.variants, currentSupplierId: input.currentSupplierId,
    suppliers: suppliers.map((supplier) => {
      const cost = supplier.issues.length === 0 && supplier.landed !== null ? amountToMicros(supplier.landed) : null;
      return { ...supplier, saving: supplier.supplierId !== input.currentSupplierId && baseline !== null && cost !== null && baseline > cost
        ? microsToAmount(baseline - cost) : null };
    }),
  };
}, { isolationLevel: "repeatable read", accessMode: "read only" });

export async function notifySavingsOpportunity(scope: IntelligenceScope, input: OpportunityInput, threshold: number) {
  const report = await compareSavingsOpportunities(scope, input);
  const eligible = report.suppliers.filter((supplier) => supplier.saving !== null && supplier.saving >= threshold)
    .sort((a, b) => b.saving! - a.saving! || a.supplierId - b.supplierId)[0];
  if (!eligible) return { created: false };
  const lines = input.lines.toSorted((a, b) => a.variantId - b.variantId);
  const fingerprint = createHash("sha256").update(JSON.stringify({ lines, current: input.currentSupplierId, alternate: eligible.supplierId })).digest("hex").slice(0, 30);
  const id = await notifyInTx(db, {
    businessId: scope.businessId, kind: "procurement_savings_opportunity", severity: "info",
    title: "Comparable supplier savings opportunity",
    body: `A current comparison estimates ${report.currency} ${eligible.saving!.toFixed(2)} in potential savings for the selected basket.`,
    payload: { locationId: scope.locationId, supplierId: eligible.supplierId, currentSupplierId: input.currentSupplierId, lines,
      requiredBy: input.requiredBy, currency: report.currency, amount: eligible.saving },
    dedupeKey: `procurement-saving:${scope.locationId}:${fingerprint}:${report.today}`, dedupeWindow: "exact",
  });
  return { created: id !== null };
}

export async function runSupplierQuotationExpiryAlerts(businessId?: number) {
  const { rows } = await db.execute<{
    businessId: number; locationId: number; requestId: number; supplierId: number; validThrough: string; expired: boolean; key: string;
  }>(sql`
    WITH due AS (
      SELECT q.business_id AS "businessId",q.location_id AS "locationId",q.request_id AS "requestId",q.supplier_id AS "supplierId",
        v.terms->>'validThrough' AS "validThrough",dates.expiry<dates.today AS expired,
        CONCAT('supplier-quotation:',q.id,':',q.version,':',CASE WHEN dates.expiry<dates.today THEN 'expired' ELSE 'expiring' END) AS key
      FROM supplier_quotations q JOIN supplier_quotation_revisions v
        ON v.quotation_id=q.id AND v.business_id=q.business_id AND v.location_id=q.location_id AND v.version=q.version
      JOIN supplier_risk_settings settings ON settings.business_id=q.business_id AND settings.enabled
      JOIN businesses b ON b.id=q.business_id AND b.status='active'
      JOIN locations l ON l.id=q.location_id AND l.business_id=q.business_id AND l.status='active'
      CROSS JOIN LATERAL (SELECT (statement_timestamp() AT TIME ZONE b.timezone)::date AS today,
        (v.terms->>'validThrough')::date AS expiry) dates
      WHERE q.status IN ('received','under_review','accepted') AND dates.expiry BETWEEN dates.today-1 AND dates.today+7
        ${businessId === undefined ? sql`` : sql`AND q.business_id=${businessId}`}
    )
    SELECT due.* FROM due WHERE NOT EXISTS(SELECT 1 FROM notifications n WHERE n.business_id=due."businessId" AND n.dedupe_key=due.key)
    ORDER BY "validThrough","businessId","requestId",key LIMIT 100
  `);
  const changedBusinesses = new Set<number>();
  let created = 0;
  for (const row of rows) {
    const id = await notifyInTx(db, {
      businessId: row.businessId, kind: "supplier_quotation_expiry", severity: "info",
      title: row.expired ? "Supplier quotation expired" : "Supplier quotation expiring",
      body: `RFQ #${row.requestId} has a supplier response valid through ${row.validThrough}. Review the quotation before purchasing.`,
      payload: { locationId: row.locationId, requestId: row.requestId, supplierId: row.supplierId, validThrough: row.validThrough },
      dedupeKey: row.key, dedupeWindow: "exact",
    }, false);
    if (id !== null) { changedBusinesses.add(row.businessId); created++; }
  }
  for (const id of changedBusinesses) publishRealtime(id, null, { kind: "notification.created" });
  return created;
}

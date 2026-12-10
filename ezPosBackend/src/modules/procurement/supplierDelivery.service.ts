import { sql } from "drizzle-orm";
import type { DbLike } from "../../services/audit.js";
import { sampleStandardDeviation } from "../replenishment/leadTime.calculations.js";
import { roundMoney } from "../../utils/roundMoney.js";

export type PerformanceScope = { businessId: number; locationId: number; supplierId: number };
type DeliveryScope = Omit<PerformanceScope, "supplierId"> & { supplierId?: number };
export type PerformancePeriod = { from: string; to: string; today: string };
type DeliveryDay = { day: string; delivered: number; accepted: number };
type Cancellation = { day: string; quantity: number; buyerRequested: boolean };
type Commitment = {
  id: number; promisedDate: string; confirmedOn: string; revisionCause: string | null;
  lines: { purchaseItemId: number; variantId: number; orderedBaseQuantity: number }[];
};
type OrderLine = {
  id: number; variantId: number; ordered: number;
  name: string; sku: string; unit: string | null;
  events: DeliveryDay[]; cancellations: Cancellation[]; missingReceiptEvidence: boolean;
};
type OrderEvidence = Record<string, unknown> & {
  purchaseId: number; purchaseOrderNumber: string; issueDay: string | null; acceptanceDay: string | null;
  original: Commitment | null; latest: Commitment | null;
  lines: OrderLine[];
};

const dates = (day: string) => Date.parse(`${day}T00:00:00Z`);
const daysBetween = (start: string, end: string) => (dates(end) - dates(start)) / 86400000;
export const addCalendarDays = (day: string, amount: number) =>
  new Date(dates(day) + amount * 86400000).toISOString().slice(0, 10);
export const rate = (numerator: number, denominator: number) => denominator > 0 ? roundMoney(numerator * 100 / denominator) : null;
const millis = (quantity: number) => Math.round(quantity * 1000);

async function readOrderEvidence(db: DbLike, scope: DeliveryScope, period: PerformancePeriod, limit?: number) {
  const { businessId, locationId, supplierId } = scope;
  const { from, to } = period;
  const { rows } = await db.execute<OrderEvidence>(sql`
    WITH bounds AS (
      SELECT timezone, least(statement_timestamp(), (${to}::date + 1)::timestamp AT TIME ZONE timezone) AS cutoff
      FROM businesses WHERE id = ${businessId}
    ), orders AS (
      SELECT p.id, p.purchase_order_number, bounds.timezone, bounds.cutoff,
        (issue.sent_at AT TIME ZONE 'UTC' AT TIME ZONE bounds.timezone)::date AS issued_on,
        (acceptance.responded_at AT TIME ZONE 'UTC' AT TIME ZONE bounds.timezone)::date AS accepted_on,
        CASE WHEN first.id IS NOT NULL THEN jsonb_build_object('id',first.id,'promisedDate',first.promised_date,
          'confirmedOn',first.confirmed_on,'revisionCause',first.revision_cause,'lines',first.ordered_lines) END AS original,
        CASE WHEN latest.id IS NOT NULL THEN jsonb_build_object('id',latest.id,'promisedDate',latest.promised_date,
          'confirmedOn',latest.confirmed_on,'revisionCause',latest.revision_cause) END AS latest
      FROM purchases p CROSS JOIN bounds
      LEFT JOIN LATERAL (
        SELECT MIN(c.sent_at) AS sent_at FROM purchase_communications c
        WHERE c.business_id = p.business_id AND c.purchase_id = p.id AND c.supplier_id = p.supplier_id
          AND (c.sent_at AT TIME ZONE 'UTC') < bounds.cutoff
          AND ((c.channel='email' AND c.status='sent') OR (c.channel='whatsapp' AND c.status='confirmed'))
      ) issue ON true
      LEFT JOIN LATERAL (
        SELECT MIN(a.responded_at) AS responded_at FROM purchase_supplier_responses a
        WHERE a.business_id=p.business_id AND a.purchase_id=p.id AND a.response_status='accepted'
          AND (a.responded_at AT TIME ZONE 'UTC') < bounds.cutoff
      ) acceptance ON true
      LEFT JOIN LATERAL (
        SELECT c.* FROM purchase_delivery_commitments c
        WHERE c.business_id=p.business_id AND c.purchase_id=p.id AND c.location_id=p.location_id AND c.supplier_id=p.supplier_id
          AND c.confirmed_on <= ${to}::date ORDER BY c.id LIMIT 1
      ) first ON true
      LEFT JOIN LATERAL (
        SELECT c.* FROM purchase_delivery_commitments c
        WHERE c.business_id=p.business_id AND c.purchase_id=p.id AND c.location_id=p.location_id AND c.supplier_id=p.supplier_id
          AND c.confirmed_on <= ${to}::date ORDER BY c.id DESC LIMIT 1
      ) latest ON true
      WHERE p.business_id=${businessId} AND p.location_id=${locationId} AND p.supplier_id IS NOT NULL
        ${supplierId === undefined ? sql`` : sql`AND p.supplier_id=${supplierId}`}
        AND (p.created_at AT TIME ZONE 'UTC') < bounds.cutoff
        AND COALESCE(first.promised_date, (issue.sent_at AT TIME ZONE 'UTC' AT TIME ZONE bounds.timezone)::date,
          (p.purchase_date AT TIME ZONE 'UTC' AT TIME ZONE bounds.timezone)::date) BETWEEN ${from}::date AND ${to}::date
    )
    SELECT o.id AS "purchaseId", o.purchase_order_number AS "purchaseOrderNumber",
      o.issued_on::text AS "issueDay", o.accepted_on::text AS "acceptanceDay", o.original, o.latest,
      COALESCE(lines.items, '[]'::jsonb) AS lines
    FROM orders o
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'id', i.id, 'variantId', i.variant_id, 'ordered', i.quantity, 'name',p.name,'sku',v.sku,'unit',u.name,
        'events', COALESCE(receipts.days, '[]'::jsonb),
        'cancellations', COALESCE(cancellations.days, '[]'::jsonb),
        'missingReceiptEvidence', i.received_quantity <> COALESCE(receipts.accepted_total, 0)
          OR i.delivered_quantity <> COALESCE(receipts.delivered_total, 0)
          OR i.cancelled_quantity <> COALESCE(cancellations.cancelled_total, 0)
      ) ORDER BY i.id) AS items
      FROM purchase_items i
      JOIN product_variants v ON v.id=i.variant_id AND v.business_id=i.business_id
      JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
      LEFT JOIN units u ON u.id=p.unit_id AND u.business_id=p.business_id
      LEFT JOIN LATERAL (
        SELECT SUM(r.accepted_quantity) AS accepted_total, SUM(r.delivered_quantity) AS delivered_total,
          jsonb_agg(jsonb_build_object('day',(r.created_at AT TIME ZONE o.timezone)::date,
            'delivered',r.delivered_quantity,'accepted',r.accepted_quantity) ORDER BY r.created_at,r.id)
            FILTER (WHERE r.created_at < o.cutoff) AS days
        FROM purchase_receiving_records r
        WHERE r.business_id=i.business_id AND r.purchase_id=i.purchase_id AND r.purchase_item_id=i.id
          AND r.variant_id=i.variant_id AND r.location_id=${locationId}
          AND r.delivered_quantity > 0 AND r.delivered_quantity < 'Infinity'::numeric
      ) receipts ON true
      LEFT JOIN LATERAL (
        SELECT SUM(d.quantity) AS cancelled_total,
          jsonb_agg(jsonb_build_object('day',(d.resolved_at AT TIME ZONE o.timezone)::date, 'quantity',d.quantity,
            'buyerRequested', d.category IS NOT DISTINCT FROM 'buyer_requested')
            ORDER BY d.resolved_at,d.id) FILTER (WHERE d.resolved_at < o.cutoff) AS days
        FROM purchase_discrepancies d WHERE d.business_id=i.business_id AND d.purchase_id=i.purchase_id AND d.purchase_item_id=i.id
          AND d.type='shortage' AND d.status='resolved' AND d.resolution='cancel' AND d.resolved_at IS NOT NULL
          AND d.quantity > 0 AND d.quantity < 'Infinity'::numeric
      ) cancellations ON true
      WHERE i.business_id=${businessId} AND i.purchase_id=o.id AND i.quantity > 0 AND i.quantity < 'Infinity'::numeric
    ) lines ON true
    ORDER BY o.id DESC
    ${limit === undefined ? sql`` : sql`LIMIT ${limit + 1}`}
  `);
  return rows;
}

function whenReached(events: DeliveryDay[], target: number, field: "delivered" | "accepted") {
  let quantity = 0;
  for (const event of events) {
    quantity += millis(event[field]);
    if (quantity >= target) return event.day;
  }
  return null;
}

function measureOrder(order: OrderEvidence, period: PerformancePeriod, tolerance: number) {
  const lineById = new Map(order.lines.map((line) => [line.id, line]));
  const baseline = order.original?.lines ?? order.lines.map((line) => ({
    purchaseItemId: line.id, variantId: line.variantId, orderedBaseQuantity: line.ordered,
  }));
  const originalDate = order.original?.promisedDate ?? null;
  const deadline = originalDate && addCalendarDays(originalDate, tolerance);
  const revision = order.latest?.id !== order.original?.id ? order.latest : null;
  const revisedDeadline = revision && revision.confirmedOn <= revision.promisedDate ? addCalendarDays(revision.promisedDate, tolerance) : null;
  const byOriginalLine = baseline.map((expected) => {
    const line = lineById.get(expected.purchaseItemId);
    const matches = line?.variantId === expected.variantId && expected.orderedBaseQuantity > 0;
    const originalQuantity = millis(expected.orderedBaseQuantity);
    const events = matches ? line.events : [];
    const cancellations = matches ? line.cancellations : [];
    const canceled = cancellations.reduce((total, row) => total + millis(row.quantity), 0);
    const eligibleBuyerReduction = cancellations.reduce((total, row) =>
      row.buyerRequested && (!originalDate || row.day <= originalDate) ? total + millis(row.quantity) : total, 0);
    const target = Math.max(0, originalQuantity - eligibleBuyerReduction);
    const accepted = events.reduce((total, row) => total + millis(row.accepted), 0);
    const delivered = events.reduce((total, row) => total + millis(row.delivered), 0);
    const acceptedOnTime = events.reduce((total, row) => deadline && row.day <= deadline ? total + millis(row.accepted) : total, 0);
    const deliveredOnTime = events.reduce((total, row) => deadline && row.day <= deadline ? total + millis(row.delivered) : total, 0);
    const acceptedByRevision = events.reduce((total, row) => revisedDeadline && row.day <= revisedDeadline ? total + millis(row.accepted) : total, 0);
    const rest = Math.max(0, originalQuantity - accepted - canceled);
    return {
      purchaseItemId: expected.purchaseItemId, variantId: expected.variantId,
      name: line?.name ?? "Variant", sku: line?.sku ?? String(expected.variantId), unit: line?.unit ?? null,
      consistent: matches && !line.missingReceiptEvidence,
      originalQuantity, target, accepted, delivered, canceled, acceptedOnTime, deliveredOnTime, acceptedByRevision, rest,
      first: events[0]?.day ?? null, latest: events.at(-1)?.day ?? null,
      fullPhysical: whenReached(events, originalQuantity, "delivered"),
      fullAccepted: whenReached(events, originalQuantity, "accepted"),
    };
  });
  const lines = byOriginalLine.filter((line) => line.target > 0);
  const consistent = byOriginalLine.length > 0 && new Set(baseline.map((line) => line.purchaseItemId)).size === baseline.length &&
    byOriginalLine.every((line) => line.consistent);
  const firstDay = byOriginalLine.flatMap((line) => line.first ?? []).sort()[0] ?? null;
  const lastDay = byOriginalLine.flatMap((line) => line.latest ?? []).sort().at(-1) ?? null;
  const fullDay = (kind: "fullPhysical" | "fullAccepted") => consistent && byOriginalLine.every((line) => line[kind] !== null)
    ? byOriginalLine.map((line) => line[kind]!).sort().at(-1)! : null;
  const fullPhysicalDay = fullDay("fullPhysical");
  const fullAcceptedDay = fullDay("fullAccepted");
  const confirmed = Boolean(order.original && originalDate && order.original.confirmedOn <= originalDate &&
    (firstDay === null || order.original.confirmedOn <= firstDay));
  const validTimeline = order.issueDay === null || firstDay === null || order.issueDay <= firstDay;
  const closed = consistent && byOriginalLine.every((line) => line.rest === 0);
  const closedWithoutDelivery = closed && byOriginalLine.every((line) => line.delivered === 0);
  const deliveryEligible = closed && !closedWithoutDelivery && confirmed && validTimeline && lines.length > 0;
  const fulfillmentEligible = closed && validTimeline && lines.length > 0 && (order.issueDay !== null || confirmed);
  const fillRate = fulfillmentEligible
    ? lines.reduce((sum, line) => sum + Math.min(line.accepted, line.target) / line.target, 0) * 100 / lines.length : null;
  const overdue = consistent && confirmed && validTimeline && !closed && deadline !== null && deadline < period.to;
  const elapsed = (start: string | null, end: string | null) =>
    consistent && validTimeline && start !== null && end !== null && start <= end ? daysBetween(start, end) : null;
  return {
    purchaseId: order.purchaseId, purchaseOrderNumber: order.purchaseOrderNumber, issueDay: order.issueDay, acceptanceDay: order.acceptanceDay,
    originalPromise: originalDate, revisedPromise: revision?.promisedDate ?? null,
    revisionCause: revision ? revision.revisionCause ?? "unknown" : null,
    firstDay, lastDay, fullPhysicalDay, fullAcceptedDay, confirmed, closed, consistent, overdue, closedWithoutDelivery,
    deliveryEligible, fulfillmentEligible, fillRate, adjustedByBuyer: byOriginalLine.some((line) => line.target !== line.originalQuantity),
    onTimeFirst: deliveryEligible && firstDay !== null && deadline !== null && firstDay <= deadline,
    onTimeFull: deliveryEligible && lines.every((line) => line.deliveredOnTime >= line.target),
    otif: deliveryEligible && lines.every((line) => line.deliveredOnTime >= line.target && line.acceptedOnTime >= line.target),
    revisedOtif: deliveryEligible && revisedDeadline !== null ? lines.every((line) => line.acceptedByRevision >= line.target) : null,
    inFull: fulfillmentEligible && lines.every((line) => line.accepted >= line.target),
    firstLeadDays: elapsed(order.issueDay, firstDay),
    fullLeadDays: elapsed(order.issueDay, fullAcceptedDay),
    afterAcceptanceDays: order.issueDay !== null && order.acceptanceDay !== null && order.acceptanceDay < order.issueDay
      ? null : elapsed(order.acceptanceDay, fullAcceptedDay),
    lines: byOriginalLine.map((line) => ({
      purchaseItemId: line.purchaseItemId, variantId: line.variantId,
      name: line.name, sku: line.sku, unit: line.unit,
      ordered: line.originalQuantity / 1000, eligibleOrdered: line.target / 1000,
      delivered: line.delivered / 1000, accepted: line.accepted / 1000, cancelled: line.canceled / 1000,
      rejected: (line.delivered - line.accepted) / 1000,
      outstanding: line.rest / 1000, overDelivered: Math.max(0, line.delivered - line.originalQuantity) / 1000,
      fillRate: rate(Math.min(line.accepted, line.target), line.target),
    })),
  };
}

function leadTimeStats(records: { days: number | null; receivedOn: string | null }[]) {
  const known = records.filter((row): row is { days: number; receivedOn: string } => row.days !== null && row.receivedOn !== null);
  const values = known.map((row) => row.days).sort((a, b) => a - b);
  const count = values.length;
  const mean = count ? values.reduce((sum, days) => sum + days, 0) / count : null;
  const median = count ? (values[Math.floor((count - 1) / 2)]! + values[Math.floor(count / 2)]!) / 2 : null;
  // Reuse the replenishment deviation definition for the same calendar-day measure.
  const deviation = mean === null ? null : sampleStandardDeviation(values, mean);
  return {
    samples: count, mean: mean === null ? null : roundMoney(mean), median, min: values[0] ?? null, max: values.at(-1) ?? null,
    recent: known.sort((a, b) => b.receivedOn.localeCompare(a.receivedOn))[0]?.days ?? null,
    standardDeviation: deviation === null ? null : roundMoney(deviation),
    conservativeDays: count >= 5 ? values[Math.ceil(count * 0.9) - 1]! : null,
  };
}

export async function readSupplierDelivery(tx: DbLike, scope: DeliveryScope, period: PerformancePeriod, tolerance: number, limit?: number) {
  const evidence = await readOrderEvidence(tx, scope, period, limit);
  const measured = (limit === undefined ? evidence : evidence.slice(0, limit)).map((order) => measureOrder(order, period, tolerance));
  const completed = measured.filter((order) => order.deliveryEligible);
  const fulfillment = measured.filter((order) => order.fillRate !== null);
  const first = leadTimeStats(measured.map((order) => ({ days: order.firstLeadDays, receivedOn: order.firstDay })));
  const full = leadTimeStats(measured.map((order) => ({ days: order.fullLeadDays, receivedOn: order.fullAcceptedDay })));
  const afterAcceptance = leadTimeStats(measured.map((order) => ({ days: order.afterAcceptanceDays, receivedOn: order.fullAcceptedDay })));
  const onTimeFirst = completed.filter((order) => order.onTimeFirst).length;
  const onTimeFull = completed.filter((order) => order.onTimeFull).length;
  const otif = completed.filter((order) => order.otif).length;
  const inFull = fulfillment.filter((order) => order.inFull).length;
  const overdueOpen = measured.filter((order) => order.overdue).length;
  return {
    ordersInPeriod: measured.length, sampleLimited: limit !== undefined && evidence.length > limit, confirmedBaselineOrders: measured.filter((order) => order.confirmed).length,
    incompleteEvidenceOrders: measured.filter((order) => !order.consistent).length,
    missingIssueOrders: measured.filter((order) => order.issueDay === null).length,
    buyerAdjustedOrders: measured.filter((order) => order.adjustedByBuyer).length,
    closedWithoutDelivery: measured.filter((order) => order.closedWithoutDelivery).length,
    overdueOpen, eligibleCompleted: completed.length, onTimeFirst, onTimeFull, otif,
    firstOnTimeRate: rate(onTimeFirst, completed.length), onTimeRate: rate(onTimeFull, completed.length), otifRate: rate(otif, completed.length),
    fulfillmentSamples: fulfillment.length, inFull, inFullRate: rate(inFull, fulfillment.length),
    meanFillRate: fulfillment.length ? roundMoney(fulfillment.reduce((sum, order) => sum + order.fillRate!, 0) / fulfillment.length) : null,
    leadTime: { first, full, afterAcceptance },
    recentOrders: measured.sort((a, b) => Number(b.overdue) - Number(a.overdue) || b.purchaseId - a.purchaseId).slice(0, 30)
      .map((order) => ({
        ...order,
        estimatedFullDay: !order.closed && order.consistent && order.issueDay !== null && full.samples >= 3 && full.median !== null
          ? addCalendarDays(order.issueDay, Math.ceil(full.median)) : null,
        conservativeFullDay: !order.closed && order.consistent && order.issueDay !== null && full.conservativeDays !== null
          ? addCalendarDays(order.issueDay, full.conservativeDays) : null,
      })),
  };
}

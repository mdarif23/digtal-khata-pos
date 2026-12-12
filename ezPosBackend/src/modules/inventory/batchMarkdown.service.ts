import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx, type DbLike, type Tx } from "../../services/audit.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { reportLocationFilter, type ReportLocationScope } from "../../utils/reportLocationScope.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { unrestrictedBatchQuantity } from "./batchAvailability.js";
import { businessExpiryDateSql, expiryPolicyField } from "./batchExpiry.js";
import { getPricingSettingsView } from "../pricing/pricing.service.js";
import { evaluateMinimumFloors } from "../pricing/pricing.saleFloors.js";
import type { BaseSaleItem } from "../sales/sales.uom.js";

type Scope = ReportLocationScope | undefined;
type Change = { action: "propose"; price: number; startsOn: string; endsOn: string; reason: string }
  | { action: "approve" | "reject" | "cancel"; id: number };

async function layer(tx: DbLike, businessId: number, batchId: number, scope: Scope, lock: boolean) {
  const today = businessExpiryDateSql(businessId);
  const result = await tx.execute<{
    variantId: number; locationId: number; list: number; cost: number | null; minimum: number | null;
    today: string; until: string | null; usable: number; days: number | null;
  }>(sql`
    SELECT b.variant_id AS "variantId", b.location_id AS "locationId", v.selling_price::float8 AS list,
      b.landed_cost_per_unit::float8 AS cost, v.min_selling_price::float8 AS minimum,
      ${today}::text AS today, b.expiry_date - ${today} AS days,
      (b.expiry_date - COALESCE(${expiryPolicyField(businessId, sql`b.variant_id`, "min_sale_days")},0))::text AS until,
      ${unrestrictedBatchQuantity(businessId, sql`b.id`, sql`b.manufacturer_lot_id`, sql`b.quantity_remaining`)} AS usable
    FROM inventory_batches b JOIN product_variants v ON v.id=b.variant_id AND v.business_id=b.business_id
    JOIN products p ON p.business_id=v.business_id AND p.id=v.product_id
    WHERE b.business_id=${businessId} AND b.id=${batchId} AND p.tracking_type='batch'
      ${reportLocationFilter(sql`b.location_id`, scope)}
    ${lock ? sql`FOR UPDATE OF b` : sql``}
  `);
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Batch unavailable.");
  const { minMarginPercent } = await getPricingSettingsView(businessId, tx);
  const safe = (price: number) => row.usable > 0 && !!row.until && row.until >= row.today &&
    row.cost !== null && Number.isFinite(row.cost) && row.cost >= 0 && price > 0 && price < row.list &&
    !evaluateMinimumFloors([{ variantId: row.variantId, quantity: 1, cost: row.cost,
      minSellingPrice: row.minimum }], [price], Math.max(0, minMarginPercent ?? 0)).length;
  return { ...row, safe };
}

export async function changeMarkdown(businessId: number, actorUserId: number, batchId: number, scope: Scope, input: Change) {
  return db.transaction(async (tx) => {
    const stock = await layer(tx, businessId, batchId, scope, true);
    const invalid = () => new ConflictError("Check availability, sale dates, list price and minimum margin before proceeding.");
    let id: number;
    if (input.action === "propose") {
      if (!stock.safe(input.price) || input.startsOn < stock.today || input.endsOn < input.startsOn ||
          input.endsOn > stock.until!) throw invalid();
      const result = await tx.execute<{ id: number }>(sql`
        INSERT INTO inventory_batch_markdowns (business_id,batch_id,list_price,offer_price,starts_on,ends_on,reason,proposed_by)
        SELECT ${businessId},${batchId},${stock.list},${input.price},${input.startsOn},${input.endsOn},${input.reason},${actorUserId}
        WHERE NOT EXISTS (SELECT 1 FROM inventory_batch_markdowns WHERE business_id=${businessId}
          AND batch_id=${batchId} AND state IN ('pending','approved')
          AND starts_on <= ${input.endsOn} AND ends_on >= ${input.startsOn}) RETURNING id
      `);
      if (!result.rows[0]) throw new ConflictError("An existing offer overlaps those dates.");
      id = result.rows[0].id;
    } else {
      id = input.id;
      const { rows: [offer] } = await tx.execute<{ price: number; list: number; ends: string; state: string }>(sql`
        SELECT offer_price::float8 AS price, list_price::float8 AS list, ends_on::text AS ends, state
        FROM inventory_batch_markdowns WHERE business_id=${businessId} AND batch_id=${batchId} AND id=${id} FOR UPDATE
      `);
      if (!offer || offer.state !== (input.action === "cancel" ? "approved" : "pending")) {
        throw new ConflictError("This offer is no longer awaiting that action.");
      }
      if (input.action === "approve" && (!stock.safe(offer.price) || offer.list !== stock.list ||
          offer.ends < stock.today || offer.ends > stock.until!)) throw invalid();
      await tx.execute(sql`UPDATE inventory_batch_markdowns SET ${input.action === "cancel"
        ? sql`state='cancelled', cancelled_at=now(), cancelled_by=${actorUserId}`
        : sql`state=${input.action === "approve" ? "approved" : "rejected"}, reviewed_at=now(), reviewed_by=${actorUserId}`}
        WHERE business_id=${businessId} AND id=${id}`);
    }
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: stock.locationId, entityId: id,
      entityType: "batch_markdown", action: "inventory.markdown_" + input.action, metadata: { batchId, ...input } });
    return { id };
  });
}

export async function markdownReview(businessId: number, batchId: number, scope: Scope, financial: boolean) {
  const stock = await layer(db, businessId, batchId, scope, false);
  const days = stock.days;
  const percent = days === null || days > 30 ? 0 : days <= 3 ? 30 : days <= 7 ? 20 : days <= 15 ? 10 : 5;
  const price = roundMoney(stock.list * (1 - percent / 100));
  const offers = await db.execute<{ id: number; state: string; price: number; starts: string; ends: string;
    reason: string; units: number; initialUnits: number; revenue: number; reduction: number; profit: number }>(sql`
    SELECT m.id,m.state,m.offer_price::float8 AS price,m.starts_on::text AS starts,m.ends_on::text AS ends,m.reason,
      COALESCE(SUM(a.quantity),0)::float8 AS units,
      COALESCE(SUM(a.initial_quantity),0)::float8 AS "initialUnits",
      COALESCE(SUM(a.net_revenue),0)::float8 AS revenue,
      COALESCE(SUM(a.quantity*(m.list_price-m.offer_price)),0)::float8 AS reduction,
      COALESCE(SUM(a.net_revenue-a.quantity*a.unit_cost),0)::float8 AS profit
    FROM inventory_batch_markdowns m LEFT JOIN (
      SELECT a.business_id,a.markdown_id,a.unit_cost,kept.quantity,a.quantity AS initial_quantity,
        ROUND(a.net_revenue*kept.quantity::numeric/a.quantity::numeric,2) AS net_revenue
      FROM batch_markdown_allocations a JOIN sale_items i ON i.id=a.sale_item_id AND i.business_id=a.business_id
      JOIN sales s ON s.id=i.sale_id AND s.business_id=i.business_id AND s.status IN ('completed','refunded')
      CROSS JOIN LATERAL (
        SELECT CASE WHEN s.status='refunded' THEN 0 ELSE GREATEST(0,a.quantity-COALESCE(SUM(r.quantity),0)) END AS quantity FROM sale_refund_items r
        WHERE r.business_id=a.business_id AND r.sale_item_id=a.sale_item_id
      ) kept
      WHERE a.business_id=${businessId}
    ) a ON a.markdown_id=m.id AND a.business_id=m.business_id
    WHERE m.business_id=${businessId} AND m.batch_id=${batchId}
    GROUP BY m.id ORDER BY (m.state IN ('pending','approved') AND m.ends_on>=${stock.today}) DESC,m.id DESC LIMIT 50
  `);
  return { today: stock.today, until: stock.until, list: stock.list, usable: stock.usable,
    suggestion: percent && stock.safe(price) ? { percent, price, days } : null,
    offers: offers.rows.map(({ revenue, profit, reduction, initialUnits, ...offer }) => ({
      ...offer, units: financial ? offer.units : null, recovery: financial ? { revenue, profit, reduction } : null,
      marginPercent: financial && revenue > 0 ? roundMoney(100 * profit / revenue) : null,
      retainedPercent: financial && initialUnits > 0 ? roundMoney(100 * offer.units / initialUnits) : null,
    })) };
}

type Selection = { markdownId?: number | null | undefined };
export async function applyBatchMarkdowns(tx: Tx, businessId: number, locationId: number, lines: BaseSaleItem[],
  selections: Selection[], incompatible: boolean, checkout: boolean) {
  if (!selections.some((s) => s.markdownId)) return;
  if (incompatible || lines.some((line) => line.overrideSnapshot || (line.discount?.value ?? 0) > 0)) {
    throw new ConflictError("Batch offers require connected checkout without other discounts or overrides.");
  }
  for (const [index, selection] of selections.entries()) {
    if (!selection.markdownId) continue;
    const line = lines[index]!;
    if (!line.batchId || line.uomConversionId || line.priceListSource) {
      throw new ConflictError("Choose one physical batch in base units at the regular list price.");
    }
    const stock = await layer(tx, businessId, line.batchId, locationId, checkout);
    const { rows: [offer] } = await tx.execute<{ price: number }>(sql`
      SELECT offer_price::float8 AS price FROM inventory_batch_markdowns
      WHERE business_id=${businessId} AND batch_id=${line.batchId} AND id=${selection.markdownId}
        AND state='approved' AND list_price=${line.unitPrice}
        AND ${businessExpiryDateSql(businessId)} BETWEEN starts_on AND ends_on
      ${checkout ? sql`FOR SHARE` : sql``}
    `);
    if (!offer || stock.variantId !== line.variantId || stock.list !== line.unitPrice ||
        stock.usable < line.quantity || !stock.safe(offer.price)) {
      throw new ConflictError("This batch offer is unavailable. Refresh the selection.");
    }
    line.markdownId = selection.markdownId;
    line.unitPrice = offer.price;
  }
}

export function rejectMarkdownStack(lines: BaseSaleItem[], group: number, promotion: number) {
  if (lines.some((line) => line.markdownId) && (group > 0 || promotion > 0)) {
    throw new ConflictError("Remove the batch offer before using group pricing or a promotion.");
  }
}

export function verifyMarkdownFloors(lines: BaseSaleItem[], costs: (number | null)[], violations: { index: number }[]) {
  if (lines.some((line, i) => line.markdownId && (costs[i] == null || violations.some((v) => v.index === i)))) {
    throw new ConflictError("Batch offers cannot bypass cost or minimum margin checks.");
  }
}

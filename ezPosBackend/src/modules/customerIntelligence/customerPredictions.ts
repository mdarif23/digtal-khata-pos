import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { ConflictError } from "../../utils/handleError.js";
import { loadPurchases, type AnalyticsScope } from "./customerAnalytics.js";
import { addDays, summarizePurchases, type Purchase } from "./customerMetrics.js";

const MODEL = "median-interval-v1";

export async function savePrediction(scope: AnalyticsScope, locationId: number, customerId: number) {
  const purchases = await loadPurchases(scope, customerId, false);
  const stats = summarizePurchases(purchases, scope.asOf, 90);
  if (!stats.window || stats.window.to <= scope.asOf) {
    throw new ConflictError("A future prediction window requires more recent repeat purchases.");
  }
  await db.execute(sql`
    INSERT INTO crm_prediction_snapshots
      (business_id, location_id, customer_id, model, as_of, purchase_from, purchase_to, observations, revenue_90d_minor)
    VALUES (${scope.businessId}, ${locationId}, ${customerId}, ${MODEL}, ${scope.asOf}, ${stats.window.from},
      ${stats.window.to}, ${stats.window.observations}, ${stats.next90DayRevenue})
    ON CONFLICT (business_id, location_id, customer_id, model, as_of) DO NOTHING
  `);
}

export async function evaluateSavedPredictions(
  scope: AnalyticsScope, locationId: number, customerId: number, purchases: Purchase[],
) {
  const rows = await db.execute<{
    id: number; model: string; asOf: string; from: string; to: string; revenue90d: string | null;
  }>(sql`
    SELECT id, model, as_of::text AS "asOf", purchase_from::text AS "from", purchase_to::text AS "to",
      revenue_90d_minor::text AS "revenue90d"
    FROM crm_prediction_snapshots
    WHERE business_id=${scope.businessId} AND location_id=${locationId} AND customer_id=${customerId}
    ORDER BY as_of DESC, id DESC LIMIT 20
  `);
  return rows.rows.map((row) => {
    const observed = purchases.filter((purchase) => purchase.locationId === locationId && purchase.day > row.asOf);
    const actual = observed.filter(({ countable }) => countable).map(({ day }) => day).sort()[0] ?? null;
    const horizon = addDays(row.asOf, 90);
    return {
      ...row, revenue90d: row.revenue90d === null ? null : Number(row.revenue90d), actual,
      status: actual ? actual >= row.from && actual <= row.to ? "within window" : "outside window"
        : scope.asOf > row.to ? "window elapsed" : "awaiting observation",
      actualRevenue90d: horizon < scope.asOf
        ? observed.filter(({ day }) => day <= horizon).reduce((total, sale) => total + sale.gross - sale.refund, 0) : null,
    };
  });
}

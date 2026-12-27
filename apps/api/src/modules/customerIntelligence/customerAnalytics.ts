import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { merchandiseRevenueSql, netRefundSql } from "../../utils/salesReportingAmounts.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { addDays, daysBetween, backtestCadence, buildCohorts, matchesSegment, rankScores, summarizePurchases, type Purchase, type SegmentFilter } from "./customerMetrics.js";

export interface AnalyticsScope {
  businessId: number;
  locationIds: number[] | null;
  timezone: string;
  asOf: string;
  channel?: string | undefined;
}

export const knownCustomerSql = sql`
  CASE WHEN s.channel IN ('pos', 'offline') THEN c.id
    WHEN s.channel='woocommerce' THEN wc.customer_id ELSE sc.id END
`;

export const identityJoinsSql = sql`
  LEFT JOIN customers c ON c.business_id=s.business_id AND c.id=s.customer_id
    AND lower(trim(c.name)) NOT IN ('walk-in', 'walk in', 'walk-in customer', 'walk in customer', 'guest', 'guest customer', 'anonymous')
  LEFT JOIN crm_shopper_links sl ON sl.business_id=s.business_id AND sl.shopper_id=s.shopper_id
  LEFT JOIN customers sc ON sc.business_id=sl.business_id AND sc.id=sl.customer_id
  LEFT JOIN crm_external_customer_links wc ON wc.business_id=s.business_id
    AND wc.integration_id=s.integration_id AND wc.external_customer_id=s.external_customer_id
  LEFT JOIN crm_customer_links link ON link.business_id=s.business_id AND link.source_id=(${knownCustomerSql})
`;

export const attributedCustomerSql = sql`COALESCE(link.target_id, ${knownCustomerSql})`;

export async function loadPurchases(scope: AnalyticsScope, customerId: number | null, includeProfit: boolean) {
  const { businessId, timezone, asOf } = scope;
  const locations = scope.locationIds;
  const cutoff = sql`least(statement_timestamp(), ((${asOf}::date + 1)::timestamp AT TIME ZONE ${timezone}))`;
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '8s'`);
    return tx.execute<Omit<Purchase, "gross" | "refund" | "discount" | "profit"> & { gross: string; refund: string; discount: string; profit: string | null }>(sql`
      WITH history AS MATERIALIZED (
        SELECT s.id, s.business_id, s.status, s.channel, s.location_id, s.created_at,
          s.final_total, s.vat, s.delivery_fee, s.discount, ${attributedCustomerSql} AS attributed
        FROM sales s ${identityJoinsSql}
        WHERE s.business_id=${businessId} AND s.status IN ('completed', 'refunded') AND s.created_at < ${cutoff}
          AND ${locations === null ? sql`true` : locations.length
            ? sql`s.location_id IN (${sql.join(locations.map((id) => sql`${id}`), sql`, `)})` : sql`false`}
          AND ${scope.channel ? sql`s.channel=${scope.channel}` : sql`true`}
          AND ${customerId === null ? sql`true` : sql`${attributedCustomerSql}=${customerId}`}
        LIMIT 100001
      )
      SELECT s.id, s.attributed AS "customerId", s.channel::text, s.location_id AS "locationId",
        (s.created_at AT TIME ZONE ${timezone})::date::text AS day,
        round((${merchandiseRevenueSql}) * 100)::text AS gross,
        round(coalesce(r.net_refund, 0) * 100)::text AS refund,
        round(coalesce(s.discount, 0) * 100)::text AS discount,
        (s.status='completed' AND s.final_total IS NOT NULL AND (coalesce(r.raw_refund, 0) = 0 OR r.raw_refund < s.final_total)) AS countable,
        ${includeProfit ? sql`
          CASE WHEN coalesce(cost.line_count, 0) > 0 AND cost.missing_count=0
          THEN round(((${merchandiseRevenueSql}) - coalesce(r.net_refund, 0) - cost.cogs + coalesce(r.restocked, 0)) * 100)::text END
        ` : sql`null::text`} AS profit
      FROM history s
      LEFT JOIN LATERAL (
        SELECT sum(r.refund_total) AS raw_refund,
          sum(${netRefundSql(sql`r.refund_total`, sql`s.vat`, sql`s.final_total`)}) AS net_refund
          ${includeProfit ? sql`, sum(CASE WHEN r.status='restock' THEN (
            SELECT sum(ri.quantity::numeric * si.cost_at_sale) FROM sale_refund_items ri
            JOIN sale_items si ON si.id=ri.sale_item_id AND si.business_id=ri.business_id AND si.sale_id=s.id
            WHERE ri.business_id=r.business_id AND ri.refund_id=r.id
          ) END) AS restocked` : sql``}
        FROM sale_refunds r WHERE r.sale_id=s.id AND r.business_id=s.business_id AND r.created_at < ${cutoff}
      ) r ON true
      ${includeProfit ? sql`LEFT JOIN LATERAL (
        SELECT count(*) AS line_count, count(*) FILTER (WHERE si.cost_at_sale <= 0) AS missing_count,
          sum(si.quantity::numeric * si.cost_at_sale) AS cogs
        FROM sale_items si WHERE si.business_id=s.business_id AND si.sale_id=s.id
      ) cost ON true` : sql``}
      ORDER BY s.created_at DESC, s.id DESC
    `);
  });
  if (result.rows.length > 100000) throw new BadRequestError("This scope exceeds 100,000 purchase records. Select a location or channel.");
  return result.rows.map((row): Purchase => ({
    ...row,
    gross: Number(row.gross),
    refund: Number(row.refund),
    discount: Number(row.discount),
    profit: row.profit === null ? null : Number(row.profit),
  }));
}

const dashboardCache = new Map<string, { until: number; result: ReturnType<typeof buildDashboard> }>();

export function getDashboard(scope: AnalyticsScope, includeProfit: boolean, periodDays: number, inactivityDays: number, filter: SegmentFilter) {
  const key = JSON.stringify([scope, includeProfit, periodDays, inactivityDays, filter]);
  const cached = dashboardCache.get(key);
  if (cached && cached.until > Date.now()) return cached.result;
  if (dashboardCache.size >= 12) dashboardCache.delete(dashboardCache.keys().next().value!);
  const result = buildDashboard(scope, includeProfit, periodDays, inactivityDays, filter);
  dashboardCache.set(key, { until: Date.now() + 15_000, result });
  void result.catch(() => { if (dashboardCache.get(key)?.result === result) dashboardCache.delete(key); });
  return result;
}

export async function buildDashboard(scope: AnalyticsScope, includeProfit: boolean, periodDays: number, inactivityDays: number, filter: SegmentFilter) {
  const purchases = await loadPurchases(scope, null, includeProfit);
  const grouped = new Map<number, Purchase[]>();
  const anonymous: Purchase[] = [];
  for (const sale of purchases) {
    if (sale.customerId === null) anonymous.push(sale);
    else {
      const group = grouped.get(sale.customerId) ?? [];
      group.push(sale);
      grouped.set(sale.customerId, group);
    }
  }
  const periodStart = addDays(scope.asOf, 1 - periodDays);
  const previousStart = addDays(periodStart, -periodDays);
  const profiles = [...grouped].flatMap(([id, history]) => {
    const lifetime = summarizePurchases(history, scope.asOf, inactivityDays);
    if (lifetime.purchases === 0) return [];
    const current = history.filter(({ day }) => day >= periodStart);
    const period = summarizePurchases(current, scope.asOf, inactivityDays);
    return [{
      id, ...lifetime, period, prior: history.some(({ day, countable }) => countable && day >= previousStart && day < periodStart),
    }];
  });
  const recency = rankScores(profiles, (row) => -(row.recency ?? 0));
  const frequency = rankScores(profiles, (row) => row.purchases);
  const monetary = rankScores(profiles, (row) => row.netSales);
  const rows = profiles.map((profile, index) => {
    const rfm = [recency[index]!, frequency[index]!, monetary[index]!];
    const segment = profile.atRisk ? "At risk" : profile.purchases === 1 ? "New / one-time"
      : rfm[0]! >= 4 && rfm[1]! >= 4 && rfm[2]! >= 4 ? "Champion" : "Repeat";
    return { ...profile, rfm, segment };
  });
  const previous = rows.filter((row) => row.prior);
  const current = rows.filter((row) => row.period.purchases > 0);
  const isNew = (row: typeof rows[number]) => row.first !== null && row.first >= periodStart;
  const selected = rows.filter((row) => matchesSegment(row, filter));
  const periodSales = purchases.filter(({ day }) => day >= periodStart);
  const byChannel = [...new Set(periodSales.map(({ channel }) => channel))].map((channel) => ({
    channel, ...summarizePurchases(periodSales.filter((sale) => sale.channel === channel), scope.asOf, inactivityDays),
  }));
  const evaluation = [...grouped.values()].map(backtestCadence).reduce((total, row) => ({
    evaluated: total.evaluated + row.evaluated,
    hits: total.hits + row.hits,
    absoluteErrorDays: total.absoluteErrorDays + row.absoluteErrorDays,
  }), { evaluated: 0, hits: 0, absoluteErrorDays: 0 });
  const secondPurchase = [...grouped.values()].flatMap((history) => {
    const days = history.filter((sale) => sale.countable).map((sale) => sale.day).reverse();
    return days.length >= 2 ? [daysBetween(days[0]!, days[1]!)] : [];
  });
  const trend = new Map<string, { month: string; customers: number; returning: number; netSales: number; profit: number | null }>();
  const monthFloor = addDays(scope.asOf, -365).slice(0, 7);
  for (const history of grouped.values()) {
    const earliest = history.findLast((row) => row.countable)?.day;
    const activeMonths = new Set<string>();
    for (const sale of history) {
      const month = sale.day.slice(0, 7);
      if (month < monthFloor) continue;
      const point = trend.get(month) ?? { month, customers: 0, returning: 0, netSales: 0, profit: includeProfit ? 0 : null };
      point.netSales += sale.gross - sale.refund;
      point.profit = point.profit === null || sale.profit === null ? null : point.profit + sale.profit;
      if (sale.countable && !activeMonths.has(month)) {
        activeMonths.add(month);
        point.customers++;
        point.returning += Number((earliest ?? sale.day).slice(0, 7) < month);
      }
      trend.set(month, point);
    }
  }
  const newSales = rows.filter(isNew).reduce((sum, row) => sum + row.period.netSales, 0);
  const returningSales = rows.filter((row) => !isNew(row)).reduce((sum, row) => sum + row.period.netSales, 0);
  return {
    selected, byChannel, periodStart,
    monthly: [...trend.values()].sort((a, b) => b.month.localeCompare(a.month)).slice(0, 12),
    secondPurchase: { rate: rows.length ? secondPurchase.length / rows.length : null,
      meanDays: secondPurchase.length ? secondPurchase.reduce((sum, days) => sum + days, 0) / secondPurchase.length : null },
    summary: summarizePurchases(periodSales, scope.asOf, inactivityDays),
    anonymous: summarizePurchases(anonymous.filter(({ day }) => day >= periodStart), scope.asOf, inactivityDays),
    newCustomers: current.filter(isNew).length,
    returningCustomers: current.filter((row) => !isNew(row)).length,
    newSales, returningSales,
    repeatRate: rows.length ? rows.filter((row) => row.purchases > 1).length / rows.length : null,
    retentionRate: previous.length ? previous.filter((row) => row.period.purchases > 0).length / previous.length : null,
    segments: Object.fromEntries([...new Set(rows.map((row) => row.segment))].map((segment) => [
      segment, rows.filter((row) => row.segment === segment).length,
    ])),
    cohorts: buildCohorts([...grouped.values()], scope.asOf),
    predictionEvaluation: {
      samples: evaluation.evaluated,
      windowHitRate: evaluation.evaluated ? evaluation.hits / evaluation.evaluated : null,
      meanAbsoluteErrorDays: evaluation.evaluated ? evaluation.absoluteErrorDays / evaluation.evaluated : null,
    },
  };
}

export async function summarizeLoyaltyParticipation(
  businessId: number,
  profiles: { id: number; period: { purchases: number; netSales: number } }[],
) {
  const ids = profiles.filter(({ period }) => period.purchases > 0).map(({ id }) => id);
  const result = await db.execute<{ customerId: number; tier: string | null }>(sql`
    SELECT cs.customer_id AS "customerId", t.name AS tier FROM customer_loyalty_state cs
    LEFT JOIN loyalty_tiers t ON t.business_id=cs.business_id AND t.id=cs.tier_id
    WHERE cs.business_id=${businessId} AND (cs.tier_id IS NOT NULL OR cs.lifetime_earned>0)
      AND cs.customer_id IN (SELECT value::int FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
  `);
  const tierById = new Map(result.rows.map((row) => [row.customerId, row.tier ?? "Loyalty members without tier"]));
  const summary = new Map<string, { tier: string; customers: number; purchases: number; netSales: number }>();
  for (const profile of profiles) {
    if (profile.period.purchases === 0) continue;
    const tier = tierById.get(profile.id) ?? "No recorded membership";
    const row = summary.get(tier) ?? { tier, customers: 0, purchases: 0, netSales: 0 };
    row.customers++;
    row.purchases += profile.period.purchases;
    row.netSales += profile.period.netSales;
    summary.set(tier, row);
  }
  return [...summary.values()].sort((a, b) => b.netSales - a.netSales || a.tier.localeCompare(b.tier));
}

export async function getProfileCustomer(businessId: number, id: number) {
  const result = await db.execute<{
    id: number; name: string; email: string | null; phone: string | null; address: string | null;
    canonicalId: number; createdAt: Date | null; group: string | null; marketingOptIn: boolean; transactionalOptOut: boolean;
    preferredChannel: "email" | "sms" | "whatsapp" | null; marketingSuppressed: boolean;
  }>(sql`
    SELECT c.id, c.name, c.email, c.phone, c.address, c.created_at AS "createdAt", g.name AS "group",
      c.marketing_opt_in AS "marketingOptIn", c.transactional_opt_out AS "transactionalOptOut",
      coalesce(l.target_id, c.id) AS "canonicalId", cp.preferred_channel AS "preferredChannel",
      coalesce(cp.suppressed,false) AS "marketingSuppressed"
    FROM customers c LEFT JOIN crm_customer_links l ON l.business_id=c.business_id AND l.source_id=c.id
    LEFT JOIN customer_groups g ON g.business_id=c.business_id AND g.id=c.customer_group_id
    LEFT JOIN crm_contact_preferences cp ON cp.business_id=c.business_id AND cp.customer_id=c.id
    WHERE c.business_id=${businessId} AND c.id=${id}
  `);
  if (!result.rows[0]) throw new NotFoundError("Customer record unavailable.");
  return result.rows[0];
}

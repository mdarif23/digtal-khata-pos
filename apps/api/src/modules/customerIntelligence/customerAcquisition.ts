import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { attributedCustomerSql, identityJoinsSql, loadPurchases, type AnalyticsScope } from "./customerAnalytics.js";
import { daysBetween, type Purchase } from "./customerMetrics.js";
import { normalizedPhoneSql } from "./customerIdentity.js";

export const acquisitionSources = [
  "physical_store", "website", "facebook", "google", "referral", "organic_search", "direct", "marketplace", "salesperson", "other",
] as const;
type Source = typeof acquisitionSources[number];
type Attribution = { customerId: number; source: Source; evidence: string; code?: string | undefined;
  minimumMinor?: number | undefined; returnDays?: number | undefined };

export async function issueReferralCode(businessId: number, locationId: number, actor: number, customerId: number) {
  return db.transaction(async (tx) => {
    const result = await tx.execute<{ code: string }>(sql`
      INSERT INTO crm_referral_codes (business_id,customer_id)
      SELECT c.business_id,c.id FROM customers c
      WHERE c.business_id=${businessId} AND c.id=${customerId}
        AND NOT EXISTS (SELECT 1 FROM crm_customer_links l WHERE l.business_id=c.business_id AND l.source_id=c.id)
      ON CONFLICT (business_id,customer_id) DO UPDATE SET customer_id=excluded.customer_id RETURNING code
    `);
    if (!result.rows[0]) throw new NotFoundError("Customer unavailable for a referral code.");
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor, action: "customer.referral_code_issued", entityType: "customer", entityId: customerId });
    return result.rows[0].code;
  });
}

export async function recordAcquisition(businessId: number, locationId: number, actor: number, input: Attribution) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(16001,${businessId})`);
    const profile = await tx.execute(sql`
      SELECT c.id FROM customers c WHERE c.business_id=${businessId} AND c.id=${input.customerId}
        AND NOT EXISTS (SELECT 1 FROM crm_customer_links l WHERE l.business_id=c.business_id AND l.source_id=c.id)
      FOR UPDATE
    `);
    if (!profile.rows.length) throw new NotFoundError("Customer unavailable for acquisition attribution.");
    let referrer: number | null = null;
    if (input.source === "referral") {
      if (!input.code || !input.minimumMinor || !input.returnDays) throw new BadRequestError("Referral code and qualification terms are required.");
      const existing = await tx.execute(sql`
        SELECT 1 FROM sales s ${identityJoinsSql}
        WHERE s.business_id=${businessId} AND s.status IN ('completed','refunded') AND ${attributedCustomerSql}=${input.customerId} LIMIT 1
      `);
      if (existing.rows.length) throw new ConflictError("Register a new customer's referral before their first purchase.");
      const country = sql`(SELECT country FROM businesses WHERE id=${businessId})`;
      const code = await tx.execute<{ id: number }>(sql`
        SELECT ref.id FROM crm_referral_codes code
        JOIN customers ref ON ref.business_id=code.business_id AND ref.id=code.customer_id
        JOIN customers recruited ON recruited.business_id=code.business_id AND recruited.id=${input.customerId}
        WHERE code.business_id=${businessId} AND code.code=${input.code}::uuid AND ref.id<>recruited.id
          AND NOT EXISTS (SELECT 1 FROM crm_customer_links l WHERE l.business_id=code.business_id AND l.source_id=code.customer_id)
          AND NOT coalesce(nullif(lower(trim(ref.email)), '') = nullif(lower(trim(recruited.email)), ''),false)
          AND NOT coalesce(${normalizedPhoneSql(sql`ref.phone`,country)} = ${normalizedPhoneSql(sql`recruited.phone`,country)},false)
      `);
      referrer = code.rows[0]?.id ?? null;
      if (referrer === null) throw new BadRequestError("This referral code is unavailable or the customers share an identity or contact.");
    }
    const result = await tx.execute<{ id: number }>(sql`
      INSERT INTO crm_acquisitions (business_id,location_id,customer_id,source,evidence,referred_by,minimum_minor,return_days)
      VALUES (${businessId},${locationId},${input.customerId},${input.source},${input.evidence},
        ${referrer},${referrer === null ? null : input.minimumMinor},${referrer === null ? null : input.returnDays})
      ON CONFLICT (business_id,customer_id) DO NOTHING RETURNING id
    `);
    if (!result.rows[0]) throw new ConflictError("Acquisition evidence already exists for this customer.");
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor, action: "customer.acquisition_recorded",
      entityType: "crm_acquisition", entityId: result.rows[0].id, metadata: { customerId: input.customerId, source: input.source } });
  });
}

export async function recordAcquisitionSpend(businessId: number, locationId: number, actor: number,
  input: { month: string; source: Source; amountMinor: number; evidence: string }) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO crm_acquisition_spend (business_id,location_id,month,source,amount_minor,evidence)
      VALUES (${businessId},${locationId},${input.month + "-01"}::date,${input.source},${input.amountMinor},${input.evidence})
      ON CONFLICT (business_id,location_id,month,source) DO UPDATE SET amount_minor=excluded.amount_minor,evidence=excluded.evidence
    `);
    await recordAuditInTx(tx, { businessId, locationId, actorUserId: actor, action: "customer.acquisition_spend_recorded",
      entityType: "crm_acquisition_spend", metadata: { month: input.month, source: input.source, amountMinor: input.amountMinor } });
  });
}

export async function getAcquisitionReport(scope: AnalyticsScope, locationId: number, month: string, includeProfit: boolean) {
  const businessId = scope.businessId;
  const [purchases, evidence, spending] = await Promise.all([
    loadPurchases({ ...scope, locationIds: null }, null, includeProfit),
    db.execute<{ customer_id: number; canonical_id: number; source: Source; location_id: number; recorded_day: string;
      referrer: number | null; minimum_minor: number | null; return_days: number | null }>(sql`
      SELECT a.customer_id, coalesce(l.target_id,a.customer_id) AS canonical_id, a.source,a.location_id,
        (a.created_at AT TIME ZONE ${scope.timezone})::date::text AS recorded_day,
        coalesce(ref.target_id,a.referred_by) AS referrer,a.minimum_minor,a.return_days
      FROM crm_acquisitions a
      LEFT JOIN crm_customer_links l ON l.business_id=a.business_id AND l.source_id=a.customer_id
      LEFT JOIN crm_customer_links ref ON ref.business_id=a.business_id AND ref.source_id=a.referred_by
      WHERE a.business_id=${businessId} ORDER BY (a.customer_id=coalesce(l.target_id,a.customer_id)) DESC,a.id
    `),
    db.execute<{ source: Source; amount: string }>(sql`
      SELECT source,amount_minor::text AS amount FROM crm_acquisition_spend
      WHERE business_id=${businessId} AND location_id=${locationId} AND month=${month + "-01"}::date
    `),
  ]);
  const evidenceById = new Map<number, typeof evidence.rows[number]>();
  for (const record of evidence.rows) if (!evidenceById.has(record.canonical_id)) evidenceById.set(record.canonical_id, record);
  const originalFirst = new Map<number, Purchase>();
  const retained = new Map<number, Purchase[]>();
  for (const order of [...purchases].reverse()) {
    if (order.customerId === null) continue;
    if (!originalFirst.has(order.customerId)) originalFirst.set(order.customerId, order);
    if (!order.countable) continue;
    const orders = retained.get(order.customerId) ?? [];
    orders.push(order);
    retained.set(order.customerId, orders);
  }
  const rows = [...acquisitionSources, "unknown" as const].map((source) => {
    const spend = spending.rows.find((row) => row.source === source);
    return { source, customers: 0, returning: 0, firstSales: 0, firstProfit: includeProfit ? 0 as number | null : null,
      observedSales: 0, spend: spend ? Number(spend.amount) : null };
  });
  const referralEvidence = [...evidenceById.values()].filter((record) => record.source === "referral"
    && record.location_id === locationId && record.referrer !== record.canonical_id && record.recorded_day.startsWith(month));
  const referrals = { recorded: referralEvidence.length, qualified: 0, returned: 0, sales: 0, repeated: 0 };
  for (const record of referralEvidence) {
    const history = retained.get(record.canonical_id) ?? [];
    const first = originalFirst.get(record.canonical_id);
    if (first && first.day >= record.recorded_day && !first.countable && first.refund > 0) referrals.returned++;
    if (!first || !first.countable || first.locationId !== locationId || first.day < record.recorded_day ||
      first.gross - first.refund < record.minimum_minor! || daysBetween(first.day, scope.asOf) < record.return_days!) continue;
    referrals.qualified++;
    referrals.sales += history.filter((sale) => sale.locationId === locationId).reduce((sum, sale) => sum + sale.gross - sale.refund, 0);
    if (history.filter((sale) => sale.locationId === locationId).length > 1) referrals.repeated++;
  }
  for (const [id, orders] of retained) {
    const first = orders[0]!;
    if (first.locationId !== locationId || !first.day.startsWith(month)) continue;
    const evidence = evidenceById.get(id);
    const source = evidence?.location_id === locationId && evidence.referrer !== id ? evidence.source : "unknown";
    const row = rows.find((entry) => entry.source === source)!;
    row.customers++;
    const local = orders.filter((sale) => sale.locationId === locationId);
    row.returning += Number(local.length > 1);
    row.firstSales += first.gross - first.refund;
    row.firstProfit = row.firstProfit === null || first.profit === null ? null : row.firstProfit + first.profit;
    row.observedSales += local.reduce((sum, sale) => sum + sale.gross - sale.refund, 0);
  }
  return { month, rows: rows.filter((row) => row.spend !== null || row.customers).map((row) => ({
    ...row, acquisitionCost: row.spend === null || !row.customers || month >= scope.asOf.slice(0, 7)
      ? null : Math.round(row.spend / row.customers),
  })), referrals };
}

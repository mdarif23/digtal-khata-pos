import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { salePaymentIntents as intents } from "../../db/schema/salePaymentIntents.js";
import { salePayments as payments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import { sslcommerzPayouts as payouts, sslcommerzSettlementLines as lines } from "../../db/schema/sslcommerzPayouts.js";

export const discrepancyKinds = ["duplicate_reference", "duplicate_capture", "capture_mismatch", "settlement_exception"] as const;

export async function listPaymentDiscrepancies(businessId: number, locations: number[] | null, input: {
  kind: (typeof discrepancyKinds)[number]; days: number; page: number;
}) {
  if (locations?.length === 0) return { rows: [], hasNext: false };
  const since = new Date(Date.now() - input.days * 86_400_000);
  const scope = locations ? inArray(sales.locationId, locations) : undefined;
  const limit = 25;
  const offset = (input.page - 1) * limit;
  const paged = <T>(rows: T[]) => ({ rows: rows.slice(0, limit), hasNext: rows.length > limit });

  if (input.kind === "duplicate_reference") {
    // Keep the same method scope as the payment uniqueness rule. Historical
    // case variants are signals for review, not evidence of a second capture.
    const reference = sql<string>`lower(btrim(${payments.reference}))`;
    const lastSeen = sql<string>`max(${payments.paymentDate})`;
    return paged(await db.select({
      method: payments.paymentMethod, reference, lastSeen,
      count: sql<number>`count(*)::integer`,
      saleIds: sql<number[]>`(array_agg(distinct ${sales.id} order by ${sales.id}))[1:10]`,
    }).from(payments).innerJoin(sales, and(eq(sales.id, payments.saleId), eq(sales.businessId, payments.businessId)))
      .where(and(eq(payments.businessId, businessId), scope, inArray(payments.paymentMethod, ["card", "bangla_qr"]),
        isNotNull(payments.reference), ne(reference, "")))
      .groupBy(payments.paymentMethod, reference)
      .having(and(sql`count(*) > 1`, sql`${lastSeen} >= ${since.toISOString()}::timestamptz::timestamp`))
      .orderBy(desc(lastSeen), payments.paymentMethod, reference).limit(limit + 1).offset(offset));
  }

  if (input.kind === "duplicate_capture") {
    const lastSeen = sql<string>`max(${intents.updatedAt})`;
    return paged(await db.select({
      provider: intents.provider, reference: intents.providerTxnId, lastSeen,
      count: sql<number>`count(distinct ${intents.capturedSalePaymentId})::integer`,
      saleIds: sql<number[]>`(array_agg(distinct ${sales.id} order by ${sales.id}))[1:10]`,
    }).from(intents).innerJoin(sales, and(eq(sales.id, intents.saleId), eq(sales.businessId, intents.businessId)))
      .where(and(eq(intents.businessId, businessId), scope, eq(intents.status, "captured"),
        isNotNull(intents.providerTxnId), ne(intents.providerTxnId, "")))
      .groupBy(intents.provider, intents.providerTxnId)
      .having(and(sql`count(distinct ${intents.capturedSalePaymentId}) > 1`,
        sql`${lastSeen} >= ${since.toISOString()}::timestamptz`))
      .orderBy(desc(lastSeen), intents.provider, intents.providerTxnId).limit(limit + 1).offset(offset));
  }

  if (input.kind === "capture_mismatch") {
    return paged(await db.select({
      intentId: intents.id, saleId: intents.saleId, provider: intents.provider, method: intents.method,
      expected: intents.amount, recorded: payments.amount, capturedAt: intents.updatedAt,
      issue: sql<string>`case when ${payments.id} is null then 'missing_payment'
        when ${payments.paymentMethod} <> ${intents.method} then 'method_mismatch'
        else 'amount_mismatch' end`,
    }).from(intents).innerJoin(sales, and(eq(sales.id, intents.saleId), eq(sales.businessId, intents.businessId)))
      .leftJoin(payments, and(eq(payments.id, intents.capturedSalePaymentId),
        eq(payments.businessId, intents.businessId), eq(payments.saleId, intents.saleId)))
      .where(and(eq(intents.businessId, businessId), scope, or(eq(intents.status, "captured"),
        and(eq(intents.status,"pending"),isNotNull(intents.providerTxnId))), gte(intents.updatedAt, since),
        or(isNull(payments.id), ne(payments.amount, intents.amount), ne(payments.paymentMethod, intents.method))))
      .orderBy(desc(intents.updatedAt), desc(intents.id)).limit(limit + 1).offset(offset));
  }

  return paged(await db.select({
    lineId: lines.id, payoutId: payouts.id, provider: payouts.provider, saleId: lines.saleId,
    status: lines.matchStatus, kind: lines.kind, grossPoisha: lines.grossPoisha, feePoisha: lines.feePoisha,
    localPoisha: lines.localPoisha, updatedAt: payouts.updatedAt,
  }).from(lines).innerJoin(payouts, and(eq(payouts.id, lines.payoutId), eq(payouts.businessId, lines.businessId)))
    .leftJoin(sales, and(eq(sales.id, lines.saleId), eq(sales.businessId, lines.businessId)))
    .where(and(eq(lines.businessId, businessId), scope, gte(payouts.updatedAt, since),
      inArray(lines.matchStatus, ["missing", "ambiguous", "amount_mismatch", "duplicate",
        "order_not_delivered", "already_collected", "unverified_collection"])))
    .orderBy(desc(payouts.updatedAt), desc(lines.id)).limit(limit + 1).offset(offset));
}

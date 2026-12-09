import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { sslcommerzSettlementLines as lines, steadfastCodRefunds as refunds } from "../../db/schema/sslcommerzPayouts.js";
import { users } from "../../db/schema/users.js";
import { recordAuditInTx, type DbLike, type Tx } from "../../services/audit.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { safeCsvCell } from "../../utils/csv.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { poishaToMoneyString } from "../../utils/money.js";
import { exportSteadfastRefundConfirmationRejections, type RefundConfirmationRecord } from "./sslcommerzSettlementCsv.js";

const batchAction = "finance.steadfast_cod_refund_bank_confirmation_imported";
const pageSize = 10;
export const refundConfirmationOutcomes = ["posted", "rejected", "duplicate", "skipped"] as const;
type HistoryFilters = {
  from?: string | undefined; to?: string | undefined; actor?: number | "former" | undefined;
  outcome?: (typeof refundConfirmationOutcomes)[number] | undefined;
  batchId?: number | undefined;
};

export type RefundConfirmationOutcome = {
  row: number; payoutId: number; lineId: number; refundId: number; consignment: string; amountPoisha: number; bankAccountId?: number;
  sourceRecord?: number | undefined;
} & (
  { status: "posted"; journalId: number } |
  { status: "rejected" | "duplicate" | "skipped"; message: string; alreadyPosted?: boolean }
);

export async function recordRefundConfirmationBatch(
  tx: Tx, scope: { businessId: number; actorUserId: number }, requestId: string, outcomes: RefundConfirmationOutcome[], sourceBatchId?: number,
) {
  const [actor] = await tx.select({ name: users.fullName }).from(users).where(eq(users.id, scope.actorUserId));
  await recordAuditInTx(tx, {
    ...scope, requestId, action: batchAction, entityType: "steadfast_cod_refund_import",
    metadata: { actorName: actor?.name ?? null, outcomes, ...(sourceBatchId === undefined ? {} : { sourceBatchId }) },
  });
}

function batchMetadata(metadata: Record<string, unknown>) {
  return {
    actorName: metadata.actorName as string | null,
    outcomes: metadata.outcomes as RefundConfirmationOutcome[],
    sourceBatchId: (metadata.sourceBatchId as number | undefined) ?? null,
  };
}

async function loadBatch(tx: DbLike, businessId: number, batchId: number) {
  const [batch] = await tx.select({ metadata: auditLog.metadata }).from(auditLog)
    .where(and(batchHistoryScope(businessId), eq(auditLog.id, batchId)));
  if (!batch) throw new NotFoundError("Bank confirmation import batch not found.");
  return batchMetadata(batch.metadata);
}

export async function validateRefundConfirmationSource(
  tx: DbLike, businessId: number, records: RefundConfirmationRecord[], expectedBatchId?: number,
) {
  const sourceBatchId = records[0]?.source?.batchId;
  if ((expectedBatchId !== undefined && expectedBatchId !== sourceBatchId)
    || records.some(({ source }) => source?.batchId !== sourceBatchId)) {
    throw new BadRequestError("Use a correction CSV from a single original batch and keep the source columns.");
  }
  if (sourceBatchId === undefined) return undefined;
  const original = await loadBatch(tx, businessId, sourceBatchId);
  if (original.sourceBatchId !== null) throw new BadRequestError("Use the original import batch as the correction source.");
  const rejected = new Map(original.outcomes.filter(({ status }) => status === "rejected").map((row) => [row.row, row]));
  const seen = new Set<number>();
  for (const record of records) {
    const row = record.source!.row;
    const source = rejected.get(row);
    if (!source || seen.has(row) || (source.refundId !== record.refundId
      && (source.payoutId !== record.payoutId || source.lineId !== record.lineId))) {
      throw new BadRequestError(`CSV record ${record.row} does not identify a distinct rejected refund from the original batch.`);
    }
    seen.add(row);
  }
  return sourceBatchId;
}

async function reviewResolutions(businessId: number, originalIds: number[]) {
  const resolved = new Map<string, number>();
  if (!originalIds.length) return resolved;
  const corrections = await db.select({ id: auditLog.id, metadata: auditLog.metadata }).from(auditLog).where(and(
    batchHistoryScope(businessId), inArray(sql<number>`(${auditLog.metadata}->>'sourceBatchId')::int`, originalIds),
  )).orderBy(auditLog.id);
  for (const { id, metadata } of corrections) {
    const { sourceBatchId, outcomes } = batchMetadata(metadata);
    for (const outcome of outcomes) {
      if (outcome.sourceRecord === undefined || !(outcome.status === "posted" || outcome.alreadyPosted)) continue;
      const key = `${sourceBatchId}:${outcome.sourceRecord}`;
      if (!resolved.has(key)) resolved.set(key, id);
    }
  }
  return resolved;
}

function batchHistoryScope(businessId: number) {
  return and(eq(auditLog.businessId, businessId), eq(auditLog.action, batchAction));
}

export async function listRefundConfirmationHistoryStaff(businessId: number) {
  return db.selectDistinctOn([auditLog.actorUserId], {
    id: auditLog.actorUserId, name: sql<string | null>`${auditLog.metadata}->>'actorName'`,
  }).from(auditLog).where(batchHistoryScope(businessId))
    .orderBy(auditLog.actorUserId, desc(auditLog.createdAt), desc(auditLog.id));
}

export async function listRefundConfirmationHistory(businessId: number, page: number | null, filters: HistoryFilters) {
  const { from, to, actor, outcome, batchId } = filters;
  const timezone = from || to ? await getBusinessTimezone(db, businessId) : undefined;
  const query = db.select({
    id: auditLog.id, actorUserId: auditLog.actorUserId, submittedAt: auditLog.createdAt, metadata: auditLog.metadata,
  }).from(auditLog).where(and(
    batchHistoryScope(businessId),
    batchId !== undefined ? eq(auditLog.id, batchId) : undefined,
    from ? gte(auditLog.createdAt, sql`(${from}::date::timestamp AT TIME ZONE ${timezone})`) : undefined,
    to ? lt(auditLog.createdAt, sql`((${to}::date + 1)::timestamp AT TIME ZONE ${timezone})`) : undefined,
    actor === "former" ? isNull(auditLog.actorUserId) : actor !== undefined ? eq(auditLog.actorUserId, actor) : undefined,
    outcome ? sql`${auditLog.metadata}->'outcomes' @> ${JSON.stringify([{ status: outcome }])}::jsonb` : undefined,
  )).orderBy(desc(auditLog.createdAt), desc(auditLog.id));
  const rows = page === null ? await query : await query.limit(pageSize + 1).offset((page - 1) * pageSize);
  const visible = (page === null ? rows : rows.slice(0, pageSize)).map(({ metadata, ...row }) => ({ ...row, ...batchMetadata(metadata) }));
  const resolved = page === null ? new Map<string, number>() : await reviewResolutions(businessId, [...new Set(
    visible.filter(({ outcomes }) => outcomes.some(({ status }) => status === "rejected")).map((batch) => batch.sourceBatchId ?? batch.id),
  )]);
  return {
    rows: visible.map((batch) => {
      const review = batch.outcomes.filter(({ status }) => status === "rejected").map(({ row, sourceRecord }) => ({
        row, resolvedByBatchId: resolved.get(`${batch.sourceBatchId ?? batch.id}:${sourceRecord ?? row}`) ?? null,
      }));
      return { ...batch, hasRejectedRows: review.length > 0, review,
        outcomes: outcome ? batch.outcomes.filter(({ status }) => status === outcome) : batch.outcomes };
    }),
    hasNext: page !== null && rows.length > pageSize,
  };
}

export async function exportRefundConfirmationBatchRejections(businessId: number, batchId: number) {
  const batch = await loadBatch(db, businessId, batchId);
  const rejected = batch.outcomes.filter(({ status }) => status === "rejected");
  if (!rejected.length) throw new NotFoundError("This batch has no rejected rows.");

  // Older audit entries lack the submitted bank account. Use the matching refund's approved account when available.
  const missing = rejected.filter(({ bankAccountId }) => bankAccountId === undefined);
  const attempts = missing.length ? await db.select({
    refundId: refunds.id, lineId: refunds.lineId, payoutId: lines.payoutId, bankAccountId: refunds.bankAccountId,
  }).from(refunds).innerJoin(lines, and(eq(lines.id, refunds.lineId), eq(lines.businessId, refunds.businessId)))
    .where(and(eq(refunds.businessId, businessId), inArray(refunds.id, missing.map(({ refundId }) => refundId)))) : [];

  const records = rejected.map((record) => {
    const attempt = attempts.find(({ refundId, lineId, payoutId }) =>
      refundId === record.refundId && lineId === record.lineId && payoutId === record.payoutId);
    // The audit trail never retains bank references. Finance supplies the reference from the bank confirmation.
    const source = { batchId: batch.sourceBatchId ?? batchId, row: record.sourceRecord ?? record.row };
    return { ...record, bankAccountId: record.bankAccountId ?? attempt?.bankAccountId ?? null, bankReference: "", source };
  });
  return exportSteadfastRefundConfirmationRejections(records);
}

export function refundConfirmationHistoryCsv(batches: Awaited<ReturnType<typeof listRefundConfirmationHistory>>["rows"]) {
  const header = ["batch_id", "submitted_at_utc", "staff_id", "staff_name", "record", "payout_id", "line_id",
    "refund_id", "consignment_id", "amount_bdt", "outcome", "journal_id", "reason"];
  const rows = batches.flatMap((batch) => batch.outcomes.map((outcome) => [
    batch.id, batch.submittedAt.toISOString(), batch.actorUserId, batch.actorName, outcome.row, outcome.payoutId,
    outcome.lineId, outcome.refundId, outcome.consignment, poishaToMoneyString(outcome.amountPoisha), outcome.status,
    outcome.status === "posted" ? outcome.journalId : "", outcome.status === "posted" ? "" : outcome.message,
  ]));
  return `\uFEFF${[header, ...rows].map((row) => row.map(safeCsvCell).join(",")).join("\r\n")}\r\n`;
}

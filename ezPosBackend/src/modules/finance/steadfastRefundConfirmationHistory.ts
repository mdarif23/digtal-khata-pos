import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { auditLog } from "../../db/schema/auditLog.js";
import { users } from "../../db/schema/users.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";

const batchAction = "finance.steadfast_cod_refund_bank_confirmation_imported";
const pageSize = 10;

export type RefundConfirmationOutcome = {
  row: number; payoutId: number; lineId: number; refundId: number; consignment: string; amountPoisha: number;
} & (
  { status: "posted"; journalId: number } |
  { status: "rejected" | "duplicate" | "skipped"; message: string }
);

export async function recordRefundConfirmationBatch(
  tx: Tx, scope: { businessId: number; actorUserId: number }, requestId: string, outcomes: RefundConfirmationOutcome[],
) {
  const [actor] = await tx.select({ name: users.fullName }).from(users).where(eq(users.id, scope.actorUserId));
  await recordAuditInTx(tx, {
    ...scope, requestId, action: batchAction, entityType: "steadfast_cod_refund_import",
    metadata: { actorName: actor?.name ?? null, outcomes },
  });
}

export async function listRefundConfirmationHistory(businessId: number, page: number) {
  const rows = await db.select({
    id: auditLog.id, actorUserId: auditLog.actorUserId, submittedAt: auditLog.createdAt, metadata: auditLog.metadata,
  }).from(auditLog).where(and(eq(auditLog.businessId, businessId), eq(auditLog.action, batchAction)))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id)).limit(pageSize + 1).offset((page - 1) * pageSize);
  return {
    rows: rows.slice(0, pageSize).map(({ metadata, ...row }) => ({
      ...row, actorName: metadata.actorName as string | null, outcomes: metadata.outcomes as RefundConfirmationOutcome[],
    })),
    hasNext: rows.length > pageSize,
  };
}

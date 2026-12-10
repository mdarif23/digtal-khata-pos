import { createHmac } from "node:crypto";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { env } from "../../config/env.js";
import { posSettings } from "../../db/schema/posSettings.js";
import { supplierAdvances, supplierInvoices } from "../../db/schema/financialLoss.js";
import { purchasePayments } from "../../db/schema/purchasePayments.js";
import { db } from "../../db/schema/index.js";
import type { Tx } from "../../services/audit.js";
import { canonicalJson, consumeApprovalInTx, type ManagerOpType } from "../../services/managerApproval.js";
import { ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";

export async function financialLossPolicy(businessId: number, executor: Pick<typeof db, "select"> = db) {
  const [row] = await executor.select({ policy: posSettings.financialLossPolicy }).from(posSettings)
    .where(eq(posSettings.businessId, businessId));
  return row?.policy ?? null;
}

export async function requireFinancialApproval(tx: Tx, scope: {
  businessId: number; actorId: number | null; locationId: number | null;
}, opType: ManagerOpType, identity: Record<string, unknown>, token?: string) {
  const { businessId, actorId, locationId } = scope;
  const reviewKey = createHmac("sha256", env.jwtSecret)
    .update(canonicalJson({ businessId, actorId, locationId, opType, identity })).digest("hex");
  if (!token) throw new ForbiddenError("Manager approval is required.", "FINANCIAL_APPROVAL_REQUIRED", { opType, reviewKey, locationId });
  return consumeApprovalInTx(tx, scope.businessId, {
    token, opType, payload: { reviewKey, locationId }, actorUserId: actorId, locationId,
  });
}

export async function lockFinancialRequest(tx: Tx, businessId: number, kind: string, key: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([businessId, kind, key])}, 0))`);
}

export async function assertNewSupplierReference(tx: Tx, businessId: number, method: typeof purchasePayments.$inferSelect.method, ref: string | null) {
  if (!ref) return;
  const normalized = await tx.execute(sql`select lower(btrim(${ref})) as reference`);
  const canonical = String(normalized.rows[0]?.reference ?? "");
  await lockFinancialRequest(tx, businessId, "supplier-reference", JSON.stringify([method, canonical]));
  const [priorPayment] = await tx.select({ id: purchasePayments.id }).from(purchasePayments)
    .where(and(eq(purchasePayments.businessId, businessId), eq(purchasePayments.method, method),
      sql`lower(btrim(${purchasePayments.externalReference})) = ${canonical}`)).limit(1);
  const [priorAdvance] = await tx.select({ id: supplierAdvances.id }).from(supplierAdvances)
    .where(and(eq(supplierAdvances.businessId, businessId), eq(supplierAdvances.method, method),
      sql`lower(btrim(${supplierAdvances.externalReference})) = ${canonical}`)).limit(1);
  if (priorPayment || priorAdvance) throw new ConflictError("This supplier disbursement reference is already recorded.");
}

export async function assertReviewedInvoiceCoverage(tx: Tx, businessId: number, purchaseId: number, cumulativeSettlement: number) {
  const [invoice] = await tx.select({ total: sql<number>`coalesce(sum(${supplierInvoices.invoicedTotal}), 0)::float8` })
    .from(supplierInvoices).where(and(eq(supplierInvoices.businessId, businessId), eq(supplierInvoices.purchaseId, purchaseId),
      isNull(supplierInvoices.voidedAt), isNotNull(supplierInvoices.reviewedAt)));
  if (roundMoney(cumulativeSettlement) > roundMoney(invoice?.total ?? 0)) {
    throw new ConflictError("Record and review the supplier invoice before settling this amount.", "SUPPLIER_INVOICE_REVIEW_REQUIRED");
  }
}

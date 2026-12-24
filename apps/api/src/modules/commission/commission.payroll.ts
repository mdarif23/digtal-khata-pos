import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { commissionEntries, commissionPayrollAllocations as allocations } from "../../db/schema/commission.js";
import { payrollRecords } from "../../db/schema/payrollFinance.js";
import { sales } from "../../db/schema/sales.js";
import type { Tx } from "../../services/audit.js";
import type { JournalLineInput } from "../../services/ledger.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { formatMinor } from "../../utils/money.js";
import { minor } from "./commission.calculations.js";
import { assertCommissionCanProgress } from "./commission.disputes.js";
import { commissionBalanceInTx, commissionExpenseCode, commissionLiabilityCode } from "./commission.finance.js";
import { postJournalEntry } from "../../services/ledger.js";

export async function replaceDraftCommissionAllocations(
  tx: Tx, record: typeof payrollRecords.$inferSelect, recipientUserId: number | null, actorUserId: number,
  entryIds: number[],
) {
  const { businessId, id: payrollRecordId } = record;
  const previous = await tx.select({ id: allocations.entryId }).from(allocations)
    .where(and(eq(allocations.businessId, businessId), eq(allocations.payrollRecordId, payrollRecordId), isNull(allocations.releasedAt)));
  if (entryIds.length && recipientUserId === null) throw new ConflictError("Link the employee to a business user first.");
  if (entryIds.length && recipientUserId === actorUserId) throw new ForbiddenError("You cannot allocate your own commission to payroll.");
  const locked = await tx.select().from(commissionEntries).where(and(eq(commissionEntries.businessId, businessId),
    inArray(commissionEntries.id, [...new Set([...entryIds, ...previous.map((row) => row.id)])]),
  )).orderBy(asc(commissionEntries.id)).for("update");
  const selected = locked.filter((entry) => entryIds.includes(entry.id));
  if (selected.length !== entryIds.length || selected.some((entry) => entry.salespersonUserId !== recipientUserId)) {
    throw new NotFoundError("One or more approved commission entries are unavailable for this employee.");
  }
  await tx.update(allocations).set({ releasedAt: new Date() }).where(and(
    eq(allocations.businessId, businessId), eq(allocations.payrollRecordId, payrollRecordId), isNull(allocations.releasedAt),
  ));
  let total = 0n;
  for (const entry of selected) {
    if (entry.recognizedAmount === null || (entry.status !== "approved" && entry.status !== "payable")) {
      throw new ConflictError("Select recognized and unpaid commission entries.");
    }
    await assertCommissionCanProgress(tx, businessId, entry.id);
    const { outstanding, net, paid } = await commissionBalanceInTx(tx, entry);
    if (outstanding <= 0n || outstanding > net - paid) throw new ConflictError("A selected commission entry has no transferable balance.");
    const [allocation] = await tx.insert(allocations).values({ businessId, entryId: entry.id, payrollRecordId,
      amount: formatMinor(outstanding) }).onConflictDoNothing().returning({ id: allocations.id });
    if (!allocation) throw new ConflictError("A selected commission entry is reserved by another payroll record.");
    total += outstanding;
  }
  return Number(formatMinor(total));
}

export async function hasDraftCommissionAllocations(tx: Tx, businessId: number, payrollRecordId: number) {
  const [active] = await tx.select({ id: allocations.id }).from(allocations)
    .where(and(eq(allocations.businessId, businessId), eq(allocations.payrollRecordId, payrollRecordId), isNull(allocations.releasedAt))).limit(1);
  return Boolean(active);
}

function readPayrollCommission(tx: Tx, businessId: number, periodId: number) {
  return tx.select({ allocation: allocations, entry: commissionEntries, locationId: sales.locationId,
    commissionAmount: payrollRecords.commissionAmount, netAmount: payrollRecords.netAmount })
    .from(allocations)
    .innerJoin(payrollRecords, and(eq(payrollRecords.businessId, businessId), eq(payrollRecords.id, allocations.payrollRecordId)))
    .innerJoin(commissionEntries, and(eq(commissionEntries.businessId, businessId), eq(commissionEntries.id, allocations.entryId)))
    .innerJoin(sales, and(eq(sales.businessId, businessId), eq(sales.id, commissionEntries.saleId)))
    .where(and(eq(allocations.businessId, businessId), isNull(allocations.releasedAt), eq(payrollRecords.periodId, periodId)))
    .orderBy(asc(commissionEntries.id)).for("update", { of: commissionEntries });
}

export async function approvePayrollCommission(tx: Tx, businessId: number, periodId: number, actorUserId: number) {
  const rows = await readPayrollCommission(tx, businessId, periodId);
  const lines: JournalLineInput[] = [];
  const byRecord = new Map<number, bigint>();
  let transferred = 0n;
  for (const row of rows) {
    const { allocation, entry, locationId } = row;
    if (entry.salespersonUserId === actorUserId) throw new ForbiddenError("You cannot approve your own commission through payroll.");
    await assertCommissionCanProgress(tx, businessId, entry.id);
    const { outstanding, net, paid } = await commissionBalanceInTx(tx, entry);
    const amount = minor(allocation.amount);
    if (allocation.approvedAt || outstanding !== amount || net - paid < amount) {
      throw new ConflictError("A linked commission balance changed. Refresh its draft payroll allocation before approving.");
    }
    const total = (byRecord.get(allocation.payrollRecordId) ?? 0n) + amount;
    byRecord.set(allocation.payrollRecordId, total);
    if (total > minor(row.commissionAmount) || total > minor(row.netAmount)) {
      throw new ConflictError("The net salary must cover the linked commission.");
    }
    lines.push({ accountCode: commissionLiabilityCode, debit: Number(allocation.amount), locationId,
      description: "Commission payable moved to payroll" });
    transferred += amount;
  }
  for (const row of rows) {
    if (byRecord.get(row.allocation.payrollRecordId) !== minor(row.commissionAmount)) {
      throw new ConflictError("Payroll commission must equal the linked obligations.");
    }
  }
  if (rows.length) await tx.update(allocations).set({ approvedAt: new Date() }).where(and(
    eq(allocations.businessId, businessId), inArray(allocations.id, rows.map(({ allocation }) => allocation.id)),
  ));
  return { lines, transferred: Number(transferred) };
}

export async function releasePayrollCommission(tx: Tx, businessId: number, periodId: number, actorUserId: number) {
  const rows = await readPayrollCommission(tx, businessId, periodId);
  for (const { entry, allocation, locationId } of rows) {
    if (!allocation.approvedAt) continue;
    const { net, paid, outstanding, transferred } = await commissionBalanceInTx(tx, entry);
    const returned = minor(allocation.amount);
    const entitlement = net - paid - (transferred - returned);
    const excess = outstanding + returned - (entitlement > 0n ? entitlement : 0n);
    if (excess <= 0n) continue;
    const amount = formatMinor(excess);
    await postJournalEntry(tx, { businessId, actorUserId, sourceType: "commission_payroll_reconciliation", sourceId: allocation.id,
      memo: `Commission liability reconciliation after payroll cancellation #${periodId}`,
      lines: [{ accountCode: commissionLiabilityCode, debit: Number(amount), locationId },
        { accountCode: commissionExpenseCode, credit: Number(amount), locationId }] });
    await tx.insert(commissionEntries).values({ businessId, saleId: entry.saleId, salespersonUserId: entry.salespersonUserId,
      ruleId: entry.ruleId, ruleNameSnapshot: entry.ruleNameSnapshot, calcMethod: entry.calcMethod, rate: entry.rate,
      baseAmount: entry.baseAmount, amount: 0, status: "reversed", originalEntryId: entry.id, liabilityReduction: amount,
      eventKey: `payroll-reconciliation:${allocation.id}`, reason: `Liability adjusted when payroll #${periodId} was cancelled` });
  }
  if (rows.length) await tx.update(allocations).set({ releasedAt: new Date() }).where(and(
    eq(allocations.businessId, businessId), inArray(allocations.id, rows.map(({ allocation }) => allocation.id)),
  ));
}

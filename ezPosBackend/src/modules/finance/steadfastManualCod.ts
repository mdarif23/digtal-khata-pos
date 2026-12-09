import { and, asc, eq, inArray, notExists } from "drizzle-orm";
import { chartOfAccounts } from "../../db/schema/chartOfAccounts.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { MANUAL_COD_COLLECTION_NOTE, salePayments } from "../../db/schema/salePayments.js";
import type { SteadfastManualCollection } from "../../db/schema/sslcommerzPayouts.js";
import type { Tx } from "../../services/audit.js";
import type { JournalLineInput } from "../../services/ledger.js";
import { toPoisha } from "../../utils/money.js";

export interface ManualCodEvidence {
  grossPoisha: number;
  collections: SteadfastManualCollection[];
  verified: boolean;
}

export async function readManualCodEvidence(tx: Tx, businessId: number, saleIds: number[]) {
  const sources = await tx.select({
    saleId: salePayments.saleId, paymentId: salePayments.id, method: salePayments.paymentMethod,
    amount: salePayments.amount, fee: salePayments.gatewayFee, reconciledLineId: salePayments.steadfastReconciledLineId,
    journalId: journalEntries.id, entryDate: journalEntries.entryDate,
    accountId: journalEntryLines.accountId, locationId: journalEntryLines.locationId,
    description: journalEntryLines.description, debit: journalEntryLines.debit, credit: journalEntryLines.credit,
    accountCode: chartOfAccounts.code, accountType: chartOfAccounts.type, isCash: chartOfAccounts.isCash,
  }).from(salePayments).leftJoin(journalEntries, and(
    eq(journalEntries.businessId, businessId), eq(journalEntries.sourceType, "sale_due_collection"),
    eq(journalEntries.status, "posted"), eq(journalEntries.sourceId, salePayments.id),
  )).leftJoin(journalEntryLines, and(
    eq(journalEntryLines.businessId, businessId), eq(journalEntryLines.entryId, journalEntries.id),
  )).leftJoin(chartOfAccounts, and(
    eq(chartOfAccounts.businessId, businessId), eq(chartOfAccounts.id, journalEntryLines.accountId),
  )).where(and(
    eq(salePayments.businessId, businessId), inArray(salePayments.saleId, saleIds),
    eq(salePayments.notes, MANUAL_COD_COLLECTION_NOTE), inArray(salePayments.paymentMethod, ["cash", "bangla_qr", "card", "sslcommerz"]),
    notExists(tx.select({ id: salePaymentIntents.id }).from(salePaymentIntents)
      .where(and(eq(salePaymentIntents.businessId, businessId), eq(salePaymentIntents.capturedSalePaymentId, salePayments.id)))),
  )).orderBy(asc(salePayments.id), asc(journalEntryLines.id));

  const result = new Map<number, ManualCodEvidence>();
  for (const journal of Map.groupBy(sources, (source) => source.paymentId).values()) {
    const payment = journal[0]!;
    const gross = toPoisha(payment.amount);
    const fee = toPoisha(payment.fee ?? 0);
    const money = result.get(payment.saleId) ?? { grossPoisha: 0, collections: [], verified: true };
    money.grossPoisha += gross;
    result.set(payment.saleId, money);
    const receivable = journal.find((line) => line.accountCode === "1040" && toPoisha(Number(line.credit)) === gross);
    const cash = journal.find((line) => line.isCash && line.accountType === "asset" && line.description === `Due collection (${payment.method})`
      && toPoisha(Number(line.debit)) === gross - fee);
    const expense = journal.find((line) => line.accountCode === "5080" && line.accountType === "expense" && toPoisha(Number(line.debit)) === fee);
    if (payment.reconciledLineId !== null || !payment.journalId || !payment.entryDate || !receivable || !cash?.accountId
      || fee < 0 || fee >= gross || (fee > 0 && !expense?.accountId) || journal.length !== (fee > 0 ? 3 : 2)) {
      money.verified = false;
      continue;
    }
    const credits = [{ accountId: cash.accountId, locationId: cash.locationId, poisha: gross - fee }];
    if (fee > 0 && expense?.accountId) credits.push({ accountId: expense.accountId, locationId: expense.locationId, poisha: fee });
    money.collections.push({ paymentId: payment.paymentId, journalId: payment.journalId, entryDate: payment.entryDate, grossPoisha: gross, credits });
  }
  return result;
}

export function buildManualCodCredits(collections: SteadfastManualCollection[]): JournalLineInput[] {
  const credits = new Map<string, SteadfastManualCollection["credits"][number]>();
  for (const collection of collections) {
    for (const line of collection.credits) {
      const key = `${line.accountId}:${line.locationId}`;
      const previous = credits.get(key);
      credits.set(key, { ...line, poisha: (previous?.poisha ?? 0) + line.poisha });
    }
  }
  return Array.from(credits.values(), ({ accountId, locationId, poisha }) => ({
    accountId, locationId, credit: poisha / 100, description: "Reclassify original Steadfast COD collection",
  }));
}

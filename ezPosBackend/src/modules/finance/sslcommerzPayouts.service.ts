import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { paymentAccounts } from "../../db/schema/paymentAccounts.js";
import {
  SSL_SETTLEMENT_EVENTS, sslcommerzPayoutDeposits, sslcommerzPayoutImports, sslcommerzPayouts, sslcommerzSettlementLines,
  steadfastCodRefundRecoveries, steadfastCodRefunds, steadfastPayoutReversals, type PayoutImportKind, type PayoutProvider,
} from "../../db/schema/sslcommerzPayouts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ensureOpenPeriodInTx, isLedgerActivatedInTx, lockPayoutReconciliation, postJournalEntry, requireSslcommerzClearingAccount, type DbOrTx } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { parseDepositCsv, parseSettlementCsv, parseSteadfastPayoutCsv, type SettlementEntry } from "./sslcommerzSettlementCsv.js";
import { assertSslcommerzRelatedEventsStillMatch, matchSslcommerzPayoutInTx } from "./sslcommerzSettlementMatching.js";
import { buildSslcommerzBankMovementLines, buildSslcommerzPostingLines, getPayoutPostingAccounts } from "./sslcommerzPayoutLedger.js";
import { buildSteadfastPostingLines, matchSteadfastPayoutInTx, prepareSteadfastPosting, recordSteadfastRemittanceInTx, requireCurrentSteadfastMatches } from "./steadfastPayouts.js";

const PAGE_SIZE = 25;
type Payout = typeof sslcommerzPayouts.$inferSelect;
type Line = typeof sslcommerzSettlementLines.$inferSelect;
type Deposit = typeof sslcommerzPayoutDeposits.$inferSelect;
type DepositAssignment = { depositId: number; bankAccountId: number };
type NonBankApproval = { kind: "zero_net"; settlementDate: string }
  | { kind: "carry_forward"; settlementDate: string; reference: string };

function groupSettlementRows(entries: SettlementEntry[]) {
  const payouts = new Map<string, SettlementEntry[]>();
  for (const entry of entries) {
    const group = payouts.get(entry.payoutReference) ?? [];
    group.push(entry);
    payouts.set(entry.payoutReference, group);
  }
  return payouts;
}

function auditEntity(provider: PayoutProvider) {
  return `${provider}_payout`;
}

function matchPayoutInTx(tx: Tx, provider: PayoutProvider, businessId: number, payoutId: number) {
  const match = provider === "steadfast" ? matchSteadfastPayoutInTx : matchSslcommerzPayoutInTx;
  return match(tx, businessId, payoutId);
}

export async function importPayoutCsv(input: {
  businessId: number; actorUserId: number; kind: PayoutImportKind; filename: string; csv: string;
  provider: PayoutProvider;
  nativeFileHash?: string;
}) {
  const { businessId, actorUserId, kind, filename, csv, provider } = input;
  const steadfast = provider === "steadfast";
  const maxSettlementChars = input.nativeFileHash ? 240_000 : undefined;
  const settlements = kind === "settlement"
    ? groupSettlementRows(steadfast ? parseSteadfastPayoutCsv(csv, maxSettlementChars) : parseSettlementCsv(csv, maxSettlementChars))
    : null;
  const deposits = kind === "deposit" ? parseDepositCsv(csv) : null;
  return db.transaction(async (tx) => {
    await lockPayoutReconciliation(tx, businessId);
    const [source] = await tx.insert(sslcommerzPayoutImports).values({
      businessId, provider, kind, filename, fingerprint: sha256OfJson(csv), csvText: csv, importedBy: actorUserId,
    }).onConflictDoNothing({ target: [
      sslcommerzPayoutImports.businessId, sslcommerzPayoutImports.provider, sslcommerzPayoutImports.kind, sslcommerzPayoutImports.fingerprint,
    ] }).returning({ id: sslcommerzPayoutImports.id });
    if (!source) return { duplicate: true, importedPayouts: 0, unchangedPayouts: 0 };

    const references = settlements ? [...settlements.keys()] : [...new Set(deposits!.map((deposit) => deposit.payoutReference))];
    const existing = await tx.select().from(sslcommerzPayouts).where(and(
      eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.provider, provider), inArray(sslcommerzPayouts.reference, references),
    ));
    const byReference = new Map(existing.map((payout) => [payout.reference, payout]));
    let importedPayouts = 0;
    let unchangedPayouts = 0;

    if (settlements) {
      const events = new Set<string>(SSL_SETTLEMENT_EVENTS);
      const eventRefs = [...new Set([...settlements.values()].flat().filter((entry) => events.has(entry.kind)).map((entry) => entry.reference))];
      const prior = eventRefs.length ? await tx.select({ kind: sslcommerzSettlementLines.kind, reference: sslcommerzSettlementLines.reference })
        .from(sslcommerzSettlementLines).where(and(eq(sslcommerzSettlementLines.businessId, businessId),
          inArray(sslcommerzSettlementLines.kind, SSL_SETTLEMENT_EVENTS), inArray(sslcommerzSettlementLines.reference, eventRefs))) : [];
      const importedEvents = new Set(prior.map((line) => `${line.kind}:${line.reference}`));
      for (const [reference, entries] of settlements) {
        const fingerprint = sha256OfJson(entries.map((entry) => JSON.stringify(entry)).sort());
        const existingPayout = byReference.get(reference);
        if (existingPayout?.settlementImportId) {
          if (existingPayout.settlementFingerprint !== fingerprint) {
            throw new ConflictError(`Payout ${reference} already has different settlement details. Review the original import before continuing.`);
          }
          unchangedPayouts++;
          continue;
        }
        for (const entry of entries) {
          if (!events.has(entry.kind)) continue;
          const key = `${entry.kind}:${entry.reference}`;
          if (importedEvents.has(key)) throw new ConflictError(`Settlement event ${entry.reference} is already linked to a payout.`);
          importedEvents.add(key);
        }
        const fields = { settlementImportId: source.id, settlementFingerprint: fingerprint, updatedAt: new Date() };
        const [payout] = existingPayout
          ? await tx.update(sslcommerzPayouts).set(fields).where(eq(sslcommerzPayouts.id, existingPayout.id)).returning({ id: sslcommerzPayouts.id })
          : await tx.insert(sslcommerzPayouts).values({ businessId, provider, reference, ...fields }).returning({ id: sslcommerzPayouts.id });
        if (!payout) throw new Error("Settlement payout could not be stored.");
        await tx.insert(sslcommerzSettlementLines).values(entries.map<typeof sslcommerzSettlementLines.$inferInsert>((entry) => ({
          businessId, payoutId: payout.id, kind: entry.kind, reference: entry.reference,
          grossPoisha: entry.grossPoisha, feePoisha: entry.feePoisha, relatedReference: entry.relatedReference ?? null,
          matchStatus: entry.kind === "fee" ? "reported_fee" : "missing",
        })));
        await matchPayoutInTx(tx, provider, businessId, payout.id);
        importedPayouts++;
      }
    } else if (deposits) {
      const attached = await tx.select().from(sslcommerzPayoutDeposits).where(and(
        eq(sslcommerzPayoutDeposits.businessId, businessId), inArray(sslcommerzPayoutDeposits.reference, deposits.map((deposit) => deposit.depositReference)),
      ));
      const linkedDeposits = new Map(attached.map((row) => [row.reference, row]));
      for (const [reference, group] of Map.groupBy(deposits, (deposit) => deposit.payoutReference)) {
        const existingPayout = byReference.get(reference);
        const additions = group.filter(({ depositReference, depositPoisha, depositDate }) => {
          const linked = linkedDeposits.get(depositReference);
          if (!linked) return true;
          if (linked.payoutId !== existingPayout?.id) throw new ConflictError(`Bank movement ${depositReference} is already linked to another payout.`);
          if (linked.amountPoisha !== depositPoisha || linked.depositDate !== depositDate) {
            throw new ConflictError(`Bank movement ${depositReference} already has a different amount or date.`);
          }
          return false;
        });
        if (!additions.length) {
          unchangedPayouts++;
          continue;
        }
        if (existingPayout?.completedAt) throw new ConflictError(`Payout ${reference} is posted. Its bank evidence is locked.`);
        if (existingPayout?.approvedAt) throw new ConflictError(`Payout ${reference} is approved. Reopen its approval before adding bank movements.`);
        const payout = existingPayout ?? (await tx.insert(sslcommerzPayouts).values({ businessId, provider, reference }).returning())[0]!;
        const [{ count } = { count: 0 }] = await tx.select({ count: sql<number>`count(*)`.mapWith(Number) })
          .from(sslcommerzPayoutDeposits).where(eq(sslcommerzPayoutDeposits.payoutId, payout.id));
        if (count + additions.length > 500) throw new ConflictError(`Payout ${reference} exceeds the 500-movement limit.`);
        await tx.insert(sslcommerzPayoutDeposits).values(additions.map((deposit) => ({
          businessId, payoutId: payout.id, importId: source.id, reference: deposit.depositReference,
          amountPoisha: deposit.depositPoisha, depositDate: deposit.depositDate,
        })));
        await tx.update(sslcommerzPayouts).set({ updatedAt: new Date() }).where(eq(sslcommerzPayouts.id, payout.id));
        importedPayouts++;
      }
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: `finance.${auditEntity(provider)}_import`,
      entityType: `${auditEntity(provider)}_import`, entityId: source.id,
      metadata: { kind, importedPayouts, unchangedPayouts, ...(input.nativeFileHash && { nativeFileHash: input.nativeFileHash }) },
    });
    return { duplicate: false, importedPayouts, unchangedPayouts };
  });
}

const emptyTotals = {
  paymentsPoisha: 0, refundsPoisha: 0, feesPoisha: 0, adjustmentDebitsPoisha: 0, adjustmentCreditsPoisha: 0,
  chargebacksPoisha: 0, recoveriesPoisha: 0, balanceOffsetsPoisha: 0, exceptions: 0, entries: 0,
};

function payoutStatus(expected: number | null, bankTotal: number | null, exceptionCount: number, disposition: Payout["nonBankDisposition"]) {
  if (exceptionCount) return "review";
  if (expected === null) return "awaiting_settlement";
  if (bankTotal === null) {
    if (expected === 0) return "zero_net";
    if (expected > 0) return "awaiting_deposit";
    return disposition === "carry_forward" ? "carry_forward" : "awaiting_debit";
  }
  if (bankTotal === expected) return "matched";
  if (expected > 0 && bankTotal >= 0 && bankTotal < expected) return "partial_deposit";
  if (expected < 0 && bankTotal <= 0 && bankTotal > expected) return "partial_debit";
  return "review";
}

function viewPayout(payout: Payout, totals = emptyTotals, deposits: Deposit[] = []) {
  const expectedPoisha = payout.settlementImportId === null ? null : totals.paymentsPoisha - totals.refundsPoisha - totals.feesPoisha
    - totals.adjustmentDebitsPoisha + totals.adjustmentCreditsPoisha - totals.chargebacksPoisha + totals.recoveriesPoisha - totals.balanceOffsetsPoisha;
  const depositPoisha = deposits.length ? deposits.reduce((sum, deposit) => sum + deposit.amountPoisha, 0) : null;
  const differencePoisha = expectedPoisha !== null && depositPoisha !== null ? depositPoisha - expectedPoisha : null;
  const status = payoutStatus(expectedPoisha, depositPoisha, totals.exceptions, payout.nonBankDisposition);
  const single = deposits.length === 1 ? deposits[0] : undefined;
  return {
    id: payout.id, reference: payout.reference, updatedAt: payout.updatedAt,
    depositReference: single?.reference ?? null, depositDate: single?.depositDate ?? null, depositPoisha,
    depositCount: deposits.length, settlementImportId: payout.settlementImportId, depositImportId: single?.importId ?? null,
    approvedAt: payout.approvedAt, approvedBy: payout.approvedBy,
    postedJournalId: payout.postedJournalId, postedBankAccountId: payout.postedBankAccountId,
    completedAt: payout.completedAt, settlementDate: payout.settlementDate, nonBankDisposition: payout.nonBankDisposition,
    carryForwardReference: payout.carryForwardReference, carriedPoisha: payout.carriedPoisha,
    ...totals, expectedPoisha, differencePoisha, status,
  };
}

export async function listPayouts(businessId: number, page: number, provider: PayoutProvider) {
  return db.transaction(async (tx) => {
    const payouts = await tx.select().from(sslcommerzPayouts).where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.provider, provider)))
      .orderBy(desc(sslcommerzPayouts.updatedAt), desc(sslcommerzPayouts.id))
      .limit(PAGE_SIZE + 1).offset((page - 1) * PAGE_SIZE);
    const visible = payouts.slice(0, PAGE_SIZE);
    if (!visible.length) return { rows: [], hasNext: false };
    const lines = sslcommerzSettlementLines;
    const totals = await tx.select({
      payoutId: lines.payoutId,
      paymentsPoisha: sql<number>`coalesce(sum(${lines.grossPoisha}) filter (where ${lines.kind} = 'payment'), 0)`.mapWith(Number),
      refundsPoisha: sql<number>`coalesce(sum(${lines.grossPoisha}) filter (where ${lines.kind} = 'refund'), 0)`.mapWith(Number),
      feesPoisha: sql<number>`coalesce(sum(${lines.feePoisha}), 0)`.mapWith(Number),
      adjustmentDebitsPoisha: sql<number>`coalesce(sum(${lines.grossPoisha}) filter (where ${lines.kind} = 'adjustment_debit'), 0)`.mapWith(Number),
      adjustmentCreditsPoisha: sql<number>`coalesce(sum(${lines.grossPoisha}) filter (where ${lines.kind} = 'adjustment_credit'), 0)`.mapWith(Number),
      chargebacksPoisha: sql<number>`coalesce(sum(${lines.grossPoisha}) filter (where ${lines.kind} = 'chargeback'), 0)`.mapWith(Number),
      recoveriesPoisha: sql<number>`coalesce(sum(${lines.grossPoisha}) filter (where ${lines.kind} = 'chargeback_reversal'), 0)`.mapWith(Number),
      balanceOffsetsPoisha: sql<number>`coalesce(sum(${lines.grossPoisha}) filter (where ${lines.kind} = 'balance_offset'), 0)`.mapWith(Number),
      exceptions: sql<number>`count(*) filter (where ${lines.matchStatus} not in ('matched', 'reported_fee', 'reported_adjustment'))`.mapWith(Number),
      entries: sql<number>`count(*)`.mapWith(Number),
    }).from(lines).where(and(eq(lines.businessId, businessId), inArray(lines.payoutId, visible.map((payout) => payout.id))))
      .groupBy(lines.payoutId);
    const byPayout = new Map(totals.map(({ payoutId, ...values }) => [payoutId, values]));
    const deposits = await tx.select().from(sslcommerzPayoutDeposits).where(and(
      eq(sslcommerzPayoutDeposits.businessId, businessId), inArray(sslcommerzPayoutDeposits.payoutId, visible.map((payout) => payout.id)),
    ));
    const depositsByPayout = Map.groupBy(deposits, (deposit) => deposit.payoutId);
    const reversalStates = provider === "steadfast" ? await tx.select({
      payoutId: steadfastPayoutReversals.payoutId, postedAt: steadfastPayoutReversals.postedAt,
    }).from(steadfastPayoutReversals).where(and(eq(steadfastPayoutReversals.businessId, businessId),
      inArray(steadfastPayoutReversals.payoutId, visible.map((payout) => payout.id)))) : [];
    const reversalsByPayout = new Map(reversalStates.map((item) => [item.payoutId, item]));
    return {
      rows: visible.map((payout) => ({
        ...viewPayout(payout, byPayout.get(payout.id), depositsByPayout.get(payout.id)),
        ...(provider === "steadfast" && { reversalStatus: reversalsByPayout.get(payout.id)?.postedAt ? "posted"
          : reversalsByPayout.has(payout.id) ? "approved" : null }),
      })),
      hasNext: payouts.length > PAGE_SIZE,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readPayout(tx: DbOrTx, businessId: number, payoutId: number, provider: PayoutProvider) {
  const result = await tx.select({
    payout: sslcommerzPayouts, line: sslcommerzSettlementLines,
    journal: {
      entryNo: journalEntries.entryNo, status: journalEntries.status,
      postedAt: journalEntries.postedAt, postedBy: journalEntries.postedByUserId,
    },
    bankAccountName: paymentAccounts.name,
  })
    .from(sslcommerzPayouts).leftJoin(sslcommerzSettlementLines, and(
      eq(sslcommerzSettlementLines.businessId, sslcommerzPayouts.businessId),
      eq(sslcommerzSettlementLines.payoutId, sslcommerzPayouts.id),
    )).leftJoin(journalEntries, and(
      eq(journalEntries.businessId, sslcommerzPayouts.businessId),
      eq(journalEntries.id, sslcommerzPayouts.postedJournalId),
    )).leftJoin(paymentAccounts, and(
      eq(paymentAccounts.businessId, sslcommerzPayouts.businessId),
      eq(paymentAccounts.id, sslcommerzPayouts.postedBankAccountId),
    )).where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId), eq(sslcommerzPayouts.provider, provider)))
    .orderBy(sslcommerzSettlementLines.id);
  const first = result[0];
  if (!first) throw new NotFoundError("Payout not found.");
  const deposits = await tx.select({
    deposit: sslcommerzPayoutDeposits,
    journal: { entryNo: journalEntries.entryNo, status: journalEntries.status, postedAt: journalEntries.postedAt },
    bankAccountName: paymentAccounts.name,
  }).from(sslcommerzPayoutDeposits)
    .leftJoin(journalEntries, eq(journalEntries.id, sslcommerzPayoutDeposits.journalId))
    .leftJoin(paymentAccounts, eq(paymentAccounts.id, sslcommerzPayoutDeposits.bankAccountId))
    .where(and(eq(sslcommerzPayoutDeposits.businessId, businessId), eq(sslcommerzPayoutDeposits.payoutId, payoutId)))
    .orderBy(asc(sslcommerzPayoutDeposits.depositDate), asc(sslcommerzPayoutDeposits.id));
  const lines: Line[] = result.flatMap(({ line }) => line ? [line] : []);
  const totals = { ...emptyTotals, entries: lines.length };
  for (const line of lines) {
    if (line.kind === "payment") totals.paymentsPoisha += line.grossPoisha;
    if (line.kind === "refund") totals.refundsPoisha += line.grossPoisha;
    if (line.kind === "adjustment_debit") totals.adjustmentDebitsPoisha += line.grossPoisha;
    if (line.kind === "adjustment_credit") totals.adjustmentCreditsPoisha += line.grossPoisha;
    if (line.kind === "chargeback") totals.chargebacksPoisha += line.grossPoisha;
    if (line.kind === "chargeback_reversal") totals.recoveriesPoisha += line.grossPoisha;
    if (line.kind === "balance_offset") totals.balanceOffsetsPoisha += line.grossPoisha;
    totals.feesPoisha += line.feePoisha;
    if (!["matched", "reported_fee", "reported_adjustment"].includes(line.matchStatus)) totals.exceptions++;
  }
  return {
    payout: first.payout, summary: viewPayout(first.payout, totals, deposits.map(({ deposit }) => deposit)),
    journal: first.journal, bankAccountName: first.bankAccountName, lines, deposits,
  };
}

export async function getPayout(businessId: number, payoutId: number, provider: PayoutProvider) {
  return db.transaction(async (tx) => {
    const { summary, lines, journal, bankAccountName, deposits } = await readPayout(tx, businessId, payoutId, provider);
    const [reclassificationJournal] = provider === "steadfast" && summary.completedAt !== null ? await tx.select({
      id: journalEntries.id, entryNo: journalEntries.entryNo, entryDate: journalEntries.entryDate,
    }).from(journalEntries).where(and(eq(journalEntries.businessId, businessId),
      eq(journalEntries.sourceType, "steadfast_payout_reclassification"), eq(journalEntries.sourceId, payoutId))).limit(1) : [];
    const [reversal] = provider === "steadfast" && summary.completedAt !== null ? await tx.select().from(steadfastPayoutReversals)
      .where(and(eq(steadfastPayoutReversals.businessId, businessId), eq(steadfastPayoutReversals.payoutId, payoutId))) : [];
    const refundLineIds = provider === "steadfast" ? lines.filter((line) => line.steadfastUnexpectedCod).map((line) => line.id) : [];
    const codRefunds = refundLineIds.length ? await tx.select({
      refund: steadfastCodRefunds, journalEntryNo: journalEntries.entryNo, journalEntryDate: journalEntries.entryDate,
      bankAccountName: paymentAccounts.name,
    }).from(steadfastCodRefunds)
      .leftJoin(journalEntries, and(eq(journalEntries.id, steadfastCodRefunds.journalId), eq(journalEntries.businessId, steadfastCodRefunds.businessId)))
      .leftJoin(paymentAccounts, and(eq(paymentAccounts.id, steadfastCodRefunds.bankAccountId), eq(paymentAccounts.businessId, steadfastCodRefunds.businessId)))
      .where(and(eq(steadfastCodRefunds.businessId, businessId), inArray(steadfastCodRefunds.lineId, refundLineIds)))
      .orderBy(desc(steadfastCodRefunds.id)) : [];
    const recoveryRows = codRefunds.length ? await tx.select({
      id: steadfastCodRefundRecoveries.id, refundId: steadfastCodRefundRecoveries.refundId, amountPoisha: steadfastCodRefundRecoveries.amountPoisha,
      entryDate: steadfastCodRefundRecoveries.entryDate, reason: steadfastCodRefundRecoveries.reason,
      recoveryReference: steadfastCodRefundRecoveries.recoveryReference, postedAt: steadfastCodRefundRecoveries.postedAt,
      journalId: steadfastCodRefundRecoveries.journalId, journalEntryNo: journalEntries.entryNo,
    }).from(steadfastCodRefundRecoveries)
      .leftJoin(journalEntries, and(eq(journalEntries.id, steadfastCodRefundRecoveries.journalId), eq(journalEntries.businessId, steadfastCodRefundRecoveries.businessId)))
      .where(and(eq(steadfastCodRefundRecoveries.businessId, businessId), isNull(steadfastCodRefundRecoveries.reopenedAt),
        inArray(steadfastCodRefundRecoveries.refundId, codRefunds.map(({ refund }) => refund.id))))
      .orderBy(desc(steadfastCodRefundRecoveries.id)) : [];
    const recoveriesByRefund = Map.groupBy(recoveryRows, ({ refundId }) => refundId);
    const refundsByLine = Map.groupBy(codRefunds.map(({ refund: { businessId: _businessId, ...refund }, ...journal }) =>
      ({ ...refund, ...journal, recoveries: recoveriesByRefund.get(refund.id) ?? [] })), ({ lineId }) => lineId);
    const refundDetails = (lineId: number, grossPoisha: number) => {
      const attempts = refundsByLine.get(lineId) ?? [];
      const payable = attempts.reduce((amount, attempt) => attempt.postedAt ? amount - attempt.amountPoisha + attempt.reversedPoisha : amount, grossPoisha);
      return { unexpectedCod: true, codRefund: attempts[0] ?? null, codRefundHistory: attempts.slice(1),
        codRefundPayablePoisha: journal?.status === "posted" && summary.completedAt ? payable : 0 };
    };
    return {
      ...summary, journal, bankAccountName,
      ...(provider === "steadfast" && {
        reclassificationJournal: reclassificationJournal ?? null,
        reversal: reversal ? {
          reason: reversal.reason, entryDate: reversal.entryDate, approvedAt: reversal.approvedAt, approvedBy: reversal.approvedBy,
          postedAt: reversal.postedAt, postedBy: reversal.postedBy,
          journals: reversal.result?.journals ?? [], restoredOrders: reversal.result?.restoredOrders ?? [],
        } : null,
      }),
      deposits: deposits.map(({ deposit: { id, reference, amountPoisha, depositDate, importId, journalId, bankAccountId }, journal, bankAccountName }) => ({
        id, reference, amountPoisha, depositDate, importId, journalId, bankAccountId, journal, bankAccountName,
      })),
      lines: lines.map(({ id, kind, reference, relatedReference, grossPoisha, feePoisha, matchStatus, saleId, localPoisha, steadfastManualCollections, steadfastUnexpectedCod }) => ({
        id, kind, reference, relatedReference, grossPoisha, feePoisha, matchStatus, saleId, localPoisha,
        ...(steadfastUnexpectedCod && refundDetails(id, grossPoisha)),
        ...(steadfastManualCollections && { manualCollections: steadfastManualCollections.map(({ paymentId, journalId, grossPoisha }) => ({
          paymentId, journalId, grossPoisha,
        })) }),
      })),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function rematchPayout(businessId: number, payoutId: number, actorUserId: number, provider: PayoutProvider) {
  await db.transaction(async (tx) => {
    await lockPayoutReconciliation(tx, businessId);
    const [payout] = await tx.select({
      id: sslcommerzPayouts.id, settlementImportId: sslcommerzPayouts.settlementImportId, approvedAt: sslcommerzPayouts.approvedAt,
    }).from(sslcommerzPayouts)
      .where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId), eq(sslcommerzPayouts.provider, provider)))
      .limit(1);
    if (!payout) throw new NotFoundError("Payout not found.");
    if (payout.approvedAt) throw new ConflictError("Reopen the payout approval before rematching its entries.");
    if (payout.settlementImportId === null) throw new ConflictError("Import the settlement details before rematching this payout.");
    await matchPayoutInTx(tx, provider, businessId, payoutId);
    await tx.update(sslcommerzPayouts).set({ updatedAt: new Date() }).where(eq(sslcommerzPayouts.id, payoutId));
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: `finance.${auditEntity(provider)}_rematch`,
      entityType: auditEntity(provider), entityId: payoutId,
    });
  });
  return getPayout(businessId, payoutId, provider);
}

export async function setPayoutApproval(businessId: number, payoutId: number, actorUserId: number, approved: boolean, provider: PayoutProvider, nonBank?: NonBankApproval) {
  await db.transaction(async (tx) => {
    await lockPayoutReconciliation(tx, businessId);
    const { payout, summary, deposits, lines } = await readPayout(tx, businessId, payoutId, provider);
    const carryForwardReference = nonBank?.kind === "carry_forward" ? nonBank.reference : null;
    if (approved === Boolean(payout.approvedAt)) {
      if (approved && ((nonBank?.kind ?? null) !== payout.nonBankDisposition || (nonBank?.settlementDate ?? null) !== payout.settlementDate
        || carryForwardReference !== payout.carryForwardReference)) throw new ConflictError("Reopen the approval to change how this settlement is posted.");
      return;
    }
    if (payout.completedAt !== null) throw new ConflictError("A posted payout approval cannot be reopened.");
    if (approved) {
      const eligible = nonBank?.kind === "zero_net" ? summary.status === "zero_net"
        : nonBank?.kind === "carry_forward" ? summary.status === "awaiting_debit" : summary.status === "matched";
      if (!eligible) throw new ConflictError("Confirm the settlement date and disposition, or match its bank movements before approving.");
      if (provider === "steadfast") {
        await requireCurrentSteadfastMatches(tx, businessId, payoutId, lines, nonBank?.settlementDate ?? deposits[0]?.deposit.depositDate);
      }
      else await assertSslcommerzRelatedEventsStillMatch(tx, businessId, payoutId, lines);
    }
    const now = new Date();
    await tx.update(sslcommerzPayouts).set({
      approvedAt: approved ? now : null, approvedBy: approved ? actorUserId : null, updatedAt: now,
      nonBankDisposition: nonBank?.kind ?? null, settlementDate: nonBank?.settlementDate ?? null, carryForwardReference,
    }).where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId)));
    await recordAuditInTx(tx, {
      businessId, actorUserId, entityType: auditEntity(provider), entityId: payoutId,
      action: `finance.${auditEntity(provider)}_${approved ? "approved" : "approval_reopened"}`,
      metadata: {
        settlementImportId: payout.settlementImportId, depositIds: deposits.map(({ deposit }) => deposit.id),
        depositPoisha: summary.depositPoisha, feesPoisha: summary.feesPoisha,
        chargebacksPoisha: summary.chargebacksPoisha, recoveriesPoisha: summary.recoveriesPoisha,
        adjustmentDebitsPoisha: summary.adjustmentDebitsPoisha, adjustmentCreditsPoisha: summary.adjustmentCreditsPoisha,
        expectedPoisha: summary.expectedPoisha, balanceOffsetsPoisha: summary.balanceOffsetsPoisha,
        ...(provider === "steadfast" && {
          manualPaymentIds: lines.flatMap((line) => line.steadfastManualCollections?.map((collection) => collection.paymentId) ?? []),
          unexpectedCod: lines.filter((line) => line.steadfastUnexpectedCod)
            .map(({ id, saleId, reference, grossPoisha }) => ({ lineId: id, saleId, consignment: reference, grossPoisha })),
          returnFees: lines.filter((line) => line.kind === "return_fee")
            .map(({ id, saleId, reference, feePoisha }) => ({ lineId: id, saleId, consignment: reference, feePoisha })),
        }),
        nonBankDisposition: nonBank?.kind ?? payout.nonBankDisposition, settlementDate: nonBank?.settlementDate ?? payout.settlementDate,
        carryForwardReference: carryForwardReference ?? payout.carryForwardReference,
      },
    });
  });
  return getPayout(businessId, payoutId, provider);
}

export async function listPayoutBankAccounts(businessId: number) {
  const accounts = await getPayoutPostingAccounts(db, businessId);
  return accounts.map(({ id, name }) => ({ id, name }));
}

export async function postPayout(businessId: number, payoutId: number, assignment: number | DepositAssignment[], actorUserId: number, provider: PayoutProvider) {
  const paidSales = await db.transaction(async (tx) => {
    await lockPayoutReconciliation(tx, businessId);
    const { payout, summary, lines, deposits } = await readPayout(tx, businessId, payoutId, provider);
    const bankByDeposit = new Map(typeof assignment === "number"
      ? deposits.map(({ deposit }) => [deposit.id, assignment] as const)
      : assignment.map(({ depositId, bankAccountId }) => [depositId, bankAccountId] as const));
    if ((deposits.length === 0 && typeof assignment === "number") || bankByDeposit.size !== deposits.length
      || (Array.isArray(assignment) && bankByDeposit.size !== assignment.length)
      || deposits.some(({ deposit }) => !bankByDeposit.has(deposit.id))) {
      throw new ConflictError("Choose a bank account for each bank movement in this settlement.");
    }
    if (payout.completedAt !== null) {
      if (provider === "steadfast") {
        const [reversed] = await tx.select({ postedAt: steadfastPayoutReversals.postedAt }).from(steadfastPayoutReversals)
          .where(and(eq(steadfastPayoutReversals.businessId, businessId), eq(steadfastPayoutReversals.payoutId, payoutId)));
        if (reversed?.postedAt) throw new ConflictError("This Steadfast remittance has been reversed.");
      }
      if (deposits.some(({ deposit }) => deposit.bankAccountId !== bankByDeposit.get(deposit.id))) {
        throw new ConflictError("This payout was already posted with different bank accounts.");
      }
      return;
    }
    if (payout.approvedAt === null) throw new ConflictError("Approve the payout before posting it.");
    const nonBank = payout.nonBankDisposition;
    if (nonBank ? summary.status !== nonBank || deposits.length !== 0 || !payout.settlementDate : summary.status !== "matched") {
      throw new ConflictError("The settlement must still match its approved disposition or bank movements.");
    }
    if (!(await isLedgerActivatedInTx(tx, businessId))) throw new ConflictError("Activate the Finance ledger before posting a payout.");
    const accounts = nonBank ? [] : await getPayoutPostingAccounts(tx, businessId);
    const bankAccounts = new Map(accounts.map((account) => [account.id, account]));
    const posting = deposits.map(({ deposit }) => {
      const bank = bankAccounts.get(bankByDeposit.get(deposit.id)!);
      if (!bank) throw new ConflictError("Choose an active BDT bank account for each bank movement.");
      return { deposit, bank, entryDate: deposit.depositDate };
    });
    const carriedPoisha = nonBank === "carry_forward" ? -summary.expectedPoisha! : null;
    const entries = nonBank ? [{ deposit: null, bank: null, entryDate: payout.settlementDate! }] : posting;
    const settlementDate = entries[0]!.entryDate;
    const steadfastMatches = provider === "steadfast" ? await requireCurrentSteadfastMatches(tx, businessId, payoutId, lines, settlementDate) : null;
    if (!steadfastMatches) await assertSslcommerzRelatedEventsStillMatch(tx, businessId, payoutId, lines);
    const steadfastAccounts = steadfastMatches ? await prepareSteadfastPosting(tx, businessId, steadfastMatches, settlementDate,
      carriedPoisha !== null || summary.balanceOffsetsPoisha > 0) : null;
    const clearingId = steadfastAccounts?.clearingId ?? (await requireSslcommerzClearingAccount(tx, businessId)).id;
    const journals: { depositId: number | null; journalEntryId: number; bankAccountId: number | null; entryDate: string; amountPoisha: number }[] = [];
    for (const [index, { deposit, bank, entryDate }] of entries.entries()) {
      const first = index === 0;
      const journalLines = steadfastMatches && steadfastAccounts ? buildSteadfastPostingLines({
        ...steadfastAccounts, matches: steadfastMatches, expectedPoisha: summary.expectedPoisha!,
        ...(deposit && bank && { bankMovement: { accountId: bank.glAccountId, amountPoisha: deposit.amountPoisha } }),
        carriedPoisha: carriedPoisha ?? 0, appliedPoisha: summary.balanceOffsetsPoisha, first,
      }) : first ? await buildSslcommerzPostingLines(tx, {
        businessId, feesPoisha: summary.feesPoisha, lines, allowNoSaleOffset: summary.expectedPoisha === 0,
        ...(deposit && bank && { bankMovement: { bankGlId: bank.glAccountId, amountPoisha: deposit.amountPoisha } }),
        ...(carriedPoisha !== null && { carriedPoisha }),
      }) : buildSslcommerzBankMovementLines(clearingId, bank!.glAccountId, deposit!.amountPoisha);
      if (!journalLines.length && nonBank === "zero_net") {
        await ensureOpenPeriodInTx(tx, businessId, entryDate);
        continue;
      }
      const { entry, reused } = await postJournalEntry(tx, {
        businessId, actorUserId, entryDate, cashFlowCategory: "operating",
        sourceType: first ? `${provider}_payout` : `${provider}_payout_deposit`, sourceId: first ? payoutId : deposit!.id,
        memo: `${provider === "steadfast" ? "Steadfast remittance" : "SSLCommerz settlement"} ${payout.reference}${deposit ? ` · ${deposit.reference}` : ""}`, lines: journalLines,
      });
      if (reused) throw new ConflictError("A journal already exists for this payout. Review the original posting.");
      if (deposit && bank) await tx.update(sslcommerzPayoutDeposits).set({ journalId: entry.id, bankAccountId: bank.id })
        .where(and(eq(sslcommerzPayoutDeposits.businessId, businessId), eq(sslcommerzPayoutDeposits.id, deposit.id)));
      journals.push({ depositId: deposit?.id ?? null, journalEntryId: entry.id, bankAccountId: bank?.id ?? null, entryDate, amountPoisha: deposit?.amountPoisha ?? 0 });
    }
    const first = journals[0];
    let reclassificationJournalId: number | null = null;
    if (steadfastAccounts?.reclassification) {
      const { entry, reused } = await postJournalEntry(tx, {
        businessId, actorUserId, ...steadfastAccounts.reclassification, cashFlowCategory: "operating",
        sourceType: "steadfast_payout_reclassification", sourceId: payoutId, memo: `Steadfast COD reclassification · ${payout.reference}`,
      });
      if (reused) throw new ConflictError("A reclassification journal already exists for this payout.");
      reclassificationJournalId = entry.id;
    }
    if (steadfastMatches) await recordSteadfastRemittanceInTx(tx, {
      businessId, actorUserId, payoutId, reference: payout.reference, paymentDate: entries.at(-1)!.entryDate, matches: steadfastMatches,
    });
    const now = new Date();
    await tx.update(sslcommerzPayouts).set({
      postedJournalId: first?.journalEntryId ?? null, postedBankAccountId: first?.bankAccountId ?? null, carriedPoisha,
      completedAt: now, updatedAt: now,
    }).where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId)));
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: `finance.${auditEntity(provider)}_posted`,
      entityType: auditEntity(provider), entityId: payoutId,
      metadata: {
        journals, approvedBy: payout.approvedBy, depositPoisha: summary.depositPoisha, feesPoisha: summary.feesPoisha,
        chargebacksPoisha: summary.chargebacksPoisha, recoveriesPoisha: summary.recoveriesPoisha,
        adjustmentDebitsPoisha: summary.adjustmentDebitsPoisha, adjustmentCreditsPoisha: summary.adjustmentCreditsPoisha,
        expectedPoisha: summary.expectedPoisha, balanceOffsetsPoisha: summary.balanceOffsetsPoisha, carriedPoisha,
        nonBankDisposition: nonBank, settlementDate: payout.settlementDate, carryForwardReference: payout.carryForwardReference,
        ...(steadfastMatches && {
          reclassificationJournalId,
          unexpectedCod: steadfastMatches.filter(({ unexpectedPoisha }) => unexpectedPoisha > 0)
            .map(({ line, order, unexpectedPoisha }) => ({ lineId: line.id, saleId: order.id, consignment: line.reference, grossPoisha: unexpectedPoisha })),
          returnFees: steadfastMatches.filter(({ line }) => line.kind === "return_fee")
            .map(({ line, order }) => ({ lineId: line.id, saleId: order.id, consignment: line.reference, feePoisha: line.feePoisha })),
          manualCollections: steadfastMatches.flatMap(({ collections }) => collections.map(({ paymentId, journalId, grossPoisha }) => ({
            paymentId, journalId, grossPoisha,
          }))),
        }),
      },
    });
    return steadfastMatches?.map(({ order }) => order.id);
  });
  paidSales?.forEach((saleId) => publishRealtime(businessId, null, { kind: "order.updated", saleId }));
  return getPayout(businessId, payoutId, provider);
}

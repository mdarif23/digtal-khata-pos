import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { paymentAccounts } from "../../db/schema/paymentAccounts.js";
import {
  sslcommerzPayoutImports, sslcommerzPayouts, sslcommerzSettlementLines, type PayoutImportKind,
} from "../../db/schema/sslcommerzPayouts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { isLedgerActivatedInTx, postJournalEntry, type DbOrTx } from "../../services/ledger.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { parseDepositCsv, parseSettlementCsv, type SettlementEntry } from "./sslcommerzSettlementCsv.js";
import { matchSslcommerzPayoutInTx } from "./sslcommerzSettlementMatching.js";
import { buildSslcommerzPostingLines, getSslcommerzPostingAccounts } from "./sslcommerzPayoutLedger.js";

const PAGE_SIZE = 25;
type Payout = typeof sslcommerzPayouts.$inferSelect;
type Line = typeof sslcommerzSettlementLines.$inferSelect;

async function lockReconciliation(tx: Tx, businessId: number) {
  // Scope the lock to this business and reconciliation workflow so two
  // imported payouts cannot both claim the same capture or refund.
  await tx.execute(sql`select pg_advisory_xact_lock(20261007, ${businessId}::int)`);
}

function groupSettlementRows(entries: SettlementEntry[]) {
  const payouts = new Map<string, SettlementEntry[]>();
  for (const entry of entries) {
    const group = payouts.get(entry.payoutReference) ?? [];
    group.push(entry);
    payouts.set(entry.payoutReference, group);
  }
  return payouts;
}

export async function importSslcommerzPayoutCsv(input: {
  businessId: number; actorUserId: number; kind: PayoutImportKind; filename: string; csv: string;
}) {
  const { businessId, actorUserId, kind, filename, csv } = input;
  const settlements = kind === "settlement" ? groupSettlementRows(parseSettlementCsv(csv)) : null;
  const deposits = kind === "deposit" ? parseDepositCsv(csv) : null;
  return db.transaction(async (tx) => {
    await lockReconciliation(tx, businessId);
    const [source] = await tx.insert(sslcommerzPayoutImports).values({
      businessId, kind, filename, fingerprint: sha256OfJson(csv), csvText: csv, importedBy: actorUserId,
    }).onConflictDoNothing({ target: [
      sslcommerzPayoutImports.businessId, sslcommerzPayoutImports.kind, sslcommerzPayoutImports.fingerprint,
    ] }).returning({ id: sslcommerzPayoutImports.id });
    if (!source) return { duplicate: true, importedPayouts: 0, unchangedPayouts: 0 };

    const references = settlements ? [...settlements.keys()] : deposits!.map((deposit) => deposit.payoutReference);
    const existing = await tx.select().from(sslcommerzPayouts).where(and(
      eq(sslcommerzPayouts.businessId, businessId), inArray(sslcommerzPayouts.reference, references),
    ));
    const byReference = new Map(existing.map((payout) => [payout.reference, payout]));
    let importedPayouts = 0;
    let unchangedPayouts = 0;

    if (settlements) {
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
        const fields = { settlementImportId: source.id, settlementFingerprint: fingerprint, updatedAt: new Date() };
        const [payout] = existingPayout
          ? await tx.update(sslcommerzPayouts).set(fields).where(eq(sslcommerzPayouts.id, existingPayout.id)).returning({ id: sslcommerzPayouts.id })
          : await tx.insert(sslcommerzPayouts).values({ businessId, reference, ...fields }).returning({ id: sslcommerzPayouts.id });
        if (!payout) throw new Error("Settlement payout could not be stored.");
        await tx.insert(sslcommerzSettlementLines).values(entries.map<typeof sslcommerzSettlementLines.$inferInsert>((entry) => ({
          businessId, payoutId: payout.id, kind: entry.kind, reference: entry.reference,
          grossPoisha: entry.grossPoisha, feePoisha: entry.feePoisha,
          matchStatus: entry.kind === "fee" ? "reported_fee" : "missing",
        })));
        await matchSslcommerzPayoutInTx(tx, businessId, payout.id);
        importedPayouts++;
      }
    } else if (deposits) {
      const depositsAlreadyUsed = await tx.select({
        payoutReference: sslcommerzPayouts.reference, depositReference: sslcommerzPayouts.depositReference,
      }).from(sslcommerzPayouts).where(and(eq(sslcommerzPayouts.businessId, businessId),
        inArray(sslcommerzPayouts.depositReference, deposits.map((deposit) => deposit.depositReference))));
      const linkedDeposits = new Map(depositsAlreadyUsed.map((row) => [row.depositReference, row.payoutReference]));
      for (const deposit of deposits) {
        const { payoutReference, ...details } = deposit;
        const existingPayout = byReference.get(payoutReference);
        if (existingPayout?.depositImportId) {
          if (existingPayout.depositReference !== deposit.depositReference
            || existingPayout.depositPoisha !== deposit.depositPoisha || existingPayout.depositDate !== deposit.depositDate) {
            throw new ConflictError(`Payout ${payoutReference} already has a different merchant deposit.`);
          }
          unchangedPayouts++;
          continue;
        }
        if (linkedDeposits.has(deposit.depositReference)) {
          throw new ConflictError(`Deposit ${deposit.depositReference} is already linked to another payout.`);
        }
        const fields = { ...details, depositImportId: source.id, updatedAt: new Date() };
        if (existingPayout) await tx.update(sslcommerzPayouts).set(fields).where(eq(sslcommerzPayouts.id, existingPayout.id));
        else await tx.insert(sslcommerzPayouts).values({ businessId, reference: payoutReference, ...fields });
        importedPayouts++;
      }
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "finance.sslcommerz_payout_import",
      entityType: "sslcommerz_payout_import", entityId: source.id,
      metadata: { kind, importedPayouts, unchangedPayouts },
    });
    return { duplicate: false, importedPayouts, unchangedPayouts };
  });
}

const emptyTotals = { paymentsPoisha: 0, refundsPoisha: 0, feesPoisha: 0, exceptions: 0, entries: 0 };

function viewPayout(payout: Payout, totals = emptyTotals) {
  const expectedPoisha = payout.settlementImportId === null ? null : totals.paymentsPoisha - totals.refundsPoisha - totals.feesPoisha;
  const differencePoisha = expectedPoisha !== null && payout.depositPoisha !== null ? payout.depositPoisha - expectedPoisha : null;
  const status = totals.exceptions > 0 || (differencePoisha !== null && differencePoisha !== 0)
    || (expectedPoisha !== null && expectedPoisha < 0)
    ? "review"
    : expectedPoisha === null ? "awaiting_settlement"
      : payout.depositPoisha !== null ? "matched"
        : expectedPoisha === 0 ? "zero_net" : "awaiting_deposit";
  return {
    id: payout.id, reference: payout.reference, updatedAt: payout.updatedAt,
    depositReference: payout.depositReference, depositDate: payout.depositDate, depositPoisha: payout.depositPoisha,
    settlementImportId: payout.settlementImportId, depositImportId: payout.depositImportId,
    approvedAt: payout.approvedAt, approvedBy: payout.approvedBy,
    postedJournalId: payout.postedJournalId, postedBankAccountId: payout.postedBankAccountId,
    ...totals, expectedPoisha, differencePoisha, status,
  };
}

export async function listSslcommerzPayouts(businessId: number, page: number) {
  return db.transaction(async (tx) => {
    const payouts = await tx.select().from(sslcommerzPayouts).where(eq(sslcommerzPayouts.businessId, businessId))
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
      exceptions: sql<number>`count(*) filter (where ${lines.matchStatus} not in ('matched', 'reported_fee'))`.mapWith(Number),
      entries: sql<number>`count(*)`.mapWith(Number),
    }).from(lines).where(and(eq(lines.businessId, businessId), inArray(lines.payoutId, visible.map((payout) => payout.id))))
      .groupBy(lines.payoutId);
    const byPayout = new Map(totals.map(({ payoutId, ...values }) => [payoutId, values]));
    return { rows: visible.map((payout) => viewPayout(payout, byPayout.get(payout.id))), hasNext: payouts.length > PAGE_SIZE };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readPayout(tx: DbOrTx, businessId: number, payoutId: number) {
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
    )).where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId)))
    .orderBy(sslcommerzSettlementLines.id);
  const first = result[0];
  if (!first) throw new NotFoundError("SSLCommerz payout not found.");
  const lines: Line[] = result.flatMap(({ line }) => line ? [line] : []);
  const totals = { ...emptyTotals, entries: lines.length };
  for (const line of lines) {
    if (line.kind === "payment") totals.paymentsPoisha += line.grossPoisha;
    if (line.kind === "refund") totals.refundsPoisha += line.grossPoisha;
    totals.feesPoisha += line.feePoisha;
    if (line.matchStatus !== "matched" && line.matchStatus !== "reported_fee") totals.exceptions++;
  }
  return {
    payout: first.payout, summary: viewPayout(first.payout, totals),
    journal: first.journal, bankAccountName: first.bankAccountName, lines,
  };
}

export async function getSslcommerzPayout(businessId: number, payoutId: number) {
  const { summary, lines, journal, bankAccountName } = await readPayout(db, businessId, payoutId);
  return {
    ...summary, journal, bankAccountName,
    lines: lines.map(({ id, kind, reference, grossPoisha, feePoisha, matchStatus, saleId, localPoisha }) => ({
      id, kind, reference, grossPoisha, feePoisha, matchStatus, saleId, localPoisha,
    })),
  };
}

export async function rematchSslcommerzPayout(businessId: number, payoutId: number, actorUserId: number) {
  await db.transaction(async (tx) => {
    await lockReconciliation(tx, businessId);
    const [payout] = await tx.select({
      id: sslcommerzPayouts.id, settlementImportId: sslcommerzPayouts.settlementImportId, approvedAt: sslcommerzPayouts.approvedAt,
    }).from(sslcommerzPayouts)
      .where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId)))
      .limit(1);
    if (!payout) throw new NotFoundError("SSLCommerz payout not found.");
    if (payout.approvedAt) throw new ConflictError("Reopen the payout approval before rematching its entries.");
    if (payout.settlementImportId === null) throw new ConflictError("Import the settlement details before rematching this payout.");
    await matchSslcommerzPayoutInTx(tx, businessId, payoutId);
    await tx.update(sslcommerzPayouts).set({ updatedAt: new Date() }).where(eq(sslcommerzPayouts.id, payoutId));
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "finance.sslcommerz_payout_rematch",
      entityType: "sslcommerz_payout", entityId: payoutId,
    });
  });
  return getSslcommerzPayout(businessId, payoutId);
}

export async function setSslcommerzPayoutApproval(businessId: number, payoutId: number, actorUserId: number, approved: boolean) {
  await db.transaction(async (tx) => {
    await lockReconciliation(tx, businessId);
    const { payout, summary } = await readPayout(tx, businessId, payoutId);
    if (approved === Boolean(payout.approvedAt)) return;
    if (payout.postedJournalId !== null) throw new ConflictError("A posted payout approval cannot be reopened.");
    if (approved && summary.status !== "matched") throw new ConflictError("Only payouts matched to a merchant deposit can be approved.");
    const now = new Date();
    await tx.update(sslcommerzPayouts).set({
      approvedAt: approved ? now : null, approvedBy: approved ? actorUserId : null, updatedAt: now,
    }).where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId)));
    await recordAuditInTx(tx, {
      businessId, actorUserId, entityType: "sslcommerz_payout", entityId: payoutId,
      action: approved ? "finance.sslcommerz_payout_approved" : "finance.sslcommerz_payout_approval_reopened",
      metadata: {
        settlementImportId: payout.settlementImportId, depositImportId: payout.depositImportId,
        depositPoisha: payout.depositPoisha, feesPoisha: summary.feesPoisha,
      },
    });
  });
  return getSslcommerzPayout(businessId, payoutId);
}

export async function listSslcommerzBankAccounts(businessId: number) {
  const accounts = await getSslcommerzPostingAccounts(db, businessId);
  return accounts.map(({ id, name }) => ({ id, name }));
}

export async function postSslcommerzPayout(businessId: number, payoutId: number, bankAccountId: number, actorUserId: number) {
  await db.transaction(async (tx) => {
    await lockReconciliation(tx, businessId);
    const { payout, summary, lines } = await readPayout(tx, businessId, payoutId);
    if (payout.postedJournalId !== null) {
      if (payout.postedBankAccountId !== bankAccountId) throw new ConflictError("This payout was already posted to another bank account.");
      return;
    }
    if (payout.approvedAt === null) throw new ConflictError("Approve the payout before posting it.");
    if (summary.status !== "matched" || payout.depositPoisha === null || payout.depositDate === null) {
      throw new ConflictError("The payout must still match its merchant deposit.");
    }
    if (!(await isLedgerActivatedInTx(tx, businessId))) throw new ConflictError("Activate the Finance ledger before posting a payout.");
    const accounts = await getSslcommerzPostingAccounts(tx, businessId);
    const bank = accounts.find((account) => account.id === bankAccountId);
    if (!bank) throw new ConflictError("Choose an active BDT bank account for this business.");
    const journalLines = await buildSslcommerzPostingLines(tx, {
      businessId, bankGlId: bank.glAccountId, depositPoisha: payout.depositPoisha, feesPoisha: summary.feesPoisha, lines,
    });
    const { entry, reused } = await postJournalEntry(tx, {
      businessId, actorUserId, entryDate: payout.depositDate,
      sourceType: "sslcommerz_payout", sourceId: payoutId, cashFlowCategory: "operating",
      memo: `SSLCommerz payout ${payout.reference}`, lines: journalLines,
    });
    if (reused) throw new ConflictError("A journal already exists for this payout. Review the original posting.");
    await tx.update(sslcommerzPayouts).set({
      postedJournalId: entry.id, postedBankAccountId: bank.id, updatedAt: new Date(),
    }).where(and(eq(sslcommerzPayouts.businessId, businessId), eq(sslcommerzPayouts.id, payoutId)));
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "finance.sslcommerz_payout_posted",
      entityType: "sslcommerz_payout", entityId: payoutId,
      metadata: {
        journalEntryId: entry.id, bankAccountId: bank.id, approvedBy: payout.approvedBy,
        depositPoisha: payout.depositPoisha, feesPoisha: summary.feesPoisha, entryDate: payout.depositDate,
      },
    });
  });
  return getSslcommerzPayout(businessId, payoutId);
}

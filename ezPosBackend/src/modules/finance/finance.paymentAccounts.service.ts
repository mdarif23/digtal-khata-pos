import { createHash } from "node:crypto";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { chartOfAccounts } from "../../db/schema/chartOfAccounts.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { paymentAccountChecks, paymentAccountTransfers, paymentMethodMappings } from "../../db/schema/paymentAccountLedger.js";
import { paymentAccounts } from "../../db/schema/paymentAccounts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { postJournalEntry, todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { toMoneyString } from "../../utils/money.js";
import { lockFinancialRequest } from "./financialLossPolicy.js";
import type { PaymentAccountCheckInput, PaymentAccountTransferInput, PaymentMethodMappingInput } from "./finance.schema.js";

async function ledgerDate(tx: Tx, businessId: number, requested?: string) {
  const today = await todayForBusiness(tx, businessId);
  const asOf = requested ?? today;
  if (asOf > today) throw new BadRequestError("Choose today or an earlier accounting date.");
  const [opening] = await tx.select({ date: journalEntries.entryDate }).from(journalEntries)
    .where(and(eq(journalEntries.businessId, businessId), eq(journalEntries.sourceType, "opening"),
      eq(journalEntries.sourceId, businessId), eq(journalEntries.status, "posted")));
  return { asOf, openingDate: opening?.date ?? null };
}

function countAccountLinks(businessId: number) {
  return db.select({
    glAccountId: paymentAccounts.glAccountId,
    count: sql<number>`count(*)::int`.as("link_count"),
  }).from(paymentAccounts).where(eq(paymentAccounts.businessId, businessId))
    .groupBy(paymentAccounts.glAccountId).as("account_links");
}

function recordedBalances(tx: Tx, businessId: number, asOf: string) {
  return tx.select({
    glAccountId: journalEntryLines.accountId,
    balance: sql<string>`sum(${journalEntryLines.debit} - ${journalEntryLines.credit})`.as("recorded_balance"),
  }).from(journalEntryLines).innerJoin(journalEntries, and(
    eq(journalEntries.id, journalEntryLines.entryId), eq(journalEntries.businessId, journalEntryLines.businessId),
  )).where(and(eq(journalEntryLines.businessId, businessId),
    inArray(journalEntries.status, ["posted", "reversed"]), lte(journalEntries.entryDate, asOf),
  )).groupBy(journalEntryLines.accountId).as("recorded_balances");
}

export function listRecordedPaymentBalances(businessId: number, requested?: string) {
  return db.transaction(async (tx) => {
    const { asOf, openingDate } = await ledgerDate(tx, businessId, requested);
    const links = countAccountLinks(businessId);
    const balances = recordedBalances(tx, businessId, asOf);
    const latest = await tx.selectDistinctOn([paymentAccountChecks.paymentAccountId]).from(paymentAccountChecks)
      .where(and(eq(paymentAccountChecks.businessId, businessId), lte(paymentAccountChecks.asOf, asOf)))
      .orderBy(paymentAccountChecks.paymentAccountId, desc(paymentAccountChecks.asOf), desc(paymentAccountChecks.id));
    const latestByAccount = new Map(latest.map((check) => [check.paymentAccountId, check]));
    const rows = await tx.select({
      account: paymentAccounts,
      linkCount: links.count,
      balance: balances.balance,
    }).from(paymentAccounts)
      .innerJoin(links, eq(links.glAccountId, paymentAccounts.glAccountId))
      .leftJoin(balances, eq(balances.glAccountId, paymentAccounts.glAccountId))
      .where(eq(paymentAccounts.businessId, businessId)).orderBy(paymentAccounts.name, paymentAccounts.id);

    return {
      asOf,
      openingDate,
      rows: rows.map(({ account, linkCount, balance }) => ({
        ...account, lastCheck: latestByAccount.get(account.id) ?? null,
        recordedBalance: linkCount === 1 && openingDate && asOf >= openingDate ? balance ?? "0.00" : null,
        attribution: linkCount === 1 ? "individual" as const : "shared_gl" as const,
      })),
      sharedGlBalances: openingDate && asOf >= openingDate
        ? [...new Map(rows.filter((row) => row.linkCount > 1)
          .map(({ account, balance }) => [account.glAccountId, { glAccountId: account.glAccountId, recordedBalance: balance ?? "0.00" }])).values()]
        : [],
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function getAccount(tx: Tx, businessId: number, id: number, lock = false) {
  const query = tx.select().from(paymentAccounts).where(and(
    eq(paymentAccounts.businessId, businessId), eq(paymentAccounts.id, id),
  ));
  const [account] = await (lock ? query.for("update") : query);
  if (!account) throw new NotFoundError("Payment account not found.");
  return account;
}

async function ensureDatedAccountOperation(tx: Tx, businessId: number, date: string) {
  const { openingDate } = await ledgerDate(tx, businessId, date);
  if (!openingDate || date < openingDate) {
    throw new ConflictError("The accounting date must be on or after Finance opening.");
  }
}

async function assertIndividualAccount(tx: Tx, businessId: number, account: typeof paymentAccounts.$inferSelect) {
  const links = countAccountLinks(businessId);
  const [gl] = await tx.select({ id: chartOfAccounts.id, linkCount: links.count }).from(chartOfAccounts)
    .innerJoin(links, eq(links.glAccountId, chartOfAccounts.id))
    .where(and(eq(chartOfAccounts.businessId, businessId), eq(chartOfAccounts.id, account.glAccountId),
      eq(chartOfAccounts.isCash, true), sql`${chartOfAccounts.archivedAt} is null`));
  if (!gl || gl.linkCount !== 1) throw new ConflictError("Choose a payment account with its own active cash GL.");
}

export function listPaymentAccountChecks(businessId: number, paymentAccountId: number) {
  return db.select().from(paymentAccountChecks).where(and(
    eq(paymentAccountChecks.businessId, businessId), eq(paymentAccountChecks.paymentAccountId, paymentAccountId),
  )).orderBy(desc(paymentAccountChecks.asOf), desc(paymentAccountChecks.id)).limit(50);
}

export function reconcilePaymentAccount(businessId: number, actorUserId: number, id: number, input: PaymentAccountCheckInput) {
  return db.transaction(async (tx) => {
    const account = await getAccount(tx, businessId, id, true);
    await assertIndividualAccount(tx, businessId, account);
    await ensureDatedAccountOperation(tx, businessId, input.asOf);
    if ((account.type === "cash") !== (input.evidence.type === "cash_count")) {
      throw new BadRequestError("Use a cash count for cash accounts and a statement for bank or wallet accounts.");
    }
    const balances = recordedBalances(tx, businessId, input.asOf);
    const [row] = await tx.select().from(balances).where(eq(balances.glAccountId, account.glAccountId));
    const recordedBalance = row?.balance ?? "0.00";
    const observedBalance = toMoneyString(input.observedBalance);
    const [check] = await tx.insert(paymentAccountChecks).values({
      businessId, paymentAccountId: id, kind: "reconciliation", asOf: input.asOf,
      observedBalance, recordedBalance, evidenceType: input.evidence.type,
      evidenceReference: input.evidence.reference, actorUserId,
    }).returning();
    if (!check) throw new Error("Failed to record the account check.");
    const matched = check.observedBalance === check.recordedBalance;
    if (matched) await tx.update(paymentAccounts).set({ lastReconciledAt: check.createdAt })
      .where(and(eq(paymentAccounts.businessId, businessId), eq(paymentAccounts.id, id)));
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "finance.payment_account.checked",
      entityType: "payment_account", entityId: id, metadata: { checkId: check.id, matched },
    });
    return { ...check, matched };
  });
}

export function listPaymentMethodMappings(businessId: number) {
  return db.select().from(paymentMethodMappings).where(eq(paymentMethodMappings.businessId, businessId))
    .orderBy(paymentMethodMappings.method);
}

export function setPaymentMethodMapping(businessId: number, actorUserId: number, input: PaymentMethodMappingInput) {
  return db.transaction(async (tx) => {
    if (input.paymentAccountId === null) {
      await tx.delete(paymentMethodMappings).where(and(
        eq(paymentMethodMappings.businessId, businessId), eq(paymentMethodMappings.method, input.method),
      ));
    } else {
      const account = await getAccount(tx, businessId, input.paymentAccountId, true);
      await assertIndividualAccount(tx, businessId, account);
      if (!account.isActive || account.currency !== "BDT" || (input.method === "cash") !== (account.type === "cash")) {
        throw new BadRequestError("Choose an active BDT account compatible with the payment method.");
      }
      await tx.insert(paymentMethodMappings).values({ businessId, ...input, paymentAccountId: input.paymentAccountId })
        .onConflictDoUpdate({
          target: [paymentMethodMappings.businessId, paymentMethodMappings.method],
          set: { paymentAccountId: input.paymentAccountId },
        });
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "finance.payment_method.mapping_changed",
      entityType: "business", entityId: businessId, metadata: input,
    });
    return input;
  });
}

export function recordPaymentAccountTransfer(businessId: number, actorUserId: number, input: PaymentAccountTransferInput) {
  return db.transaction(async (tx) => {
    const requestHash = createHash("sha256").update(JSON.stringify([
      input.fromAccountId, input.toAccountId, toMoneyString(input.amount), input.entryDate, input.reference,
    ])).digest("hex");
    await lockFinancialRequest(tx, businessId, "payment-account-transfer", input.requestId);
    const [prior] = await tx.select().from(paymentAccountTransfers).where(and(
      eq(paymentAccountTransfers.businessId, businessId), eq(paymentAccountTransfers.requestId, input.requestId),
    ));
    if (prior) {
      if (prior.requestHash !== requestHash) throw new ConflictError("This request ID is already in use.");
      return { id: prior.id, journalEntryId: prior.journalEntryId, replayed: true };
    }
    await ensureDatedAccountOperation(tx, businessId, input.entryDate);
    const accountIds = [input.fromAccountId, input.toAccountId].sort((a, b) => a - b);
    const accounts = [];
    for (const id of accountIds) accounts.push(await getAccount(tx, businessId, id, true));
    const [from, to] = input.fromAccountId === accountIds[0] ? accounts : accounts.reverse();
    if (!from || !to || from.id === to.id) throw new BadRequestError("Choose two different accounts.");
    if (!from.isActive || !to.isActive || from.currency !== "BDT" || to.currency !== from.currency) {
      throw new BadRequestError("Choose two active BDT accounts.");
    }
    await assertIndividualAccount(tx, businessId, from);
    await assertIndividualAccount(tx, businessId, to);
    const [transfer] = await tx.insert(paymentAccountTransfers).values({
      businessId, requestId: input.requestId, requestHash, fromAccountId: from.id, toAccountId: to.id,
    }).returning();
    if (!transfer) throw new Error("Failed to register the transfer.");
    const { entry } = await postJournalEntry(tx, {
      businessId, actorUserId, entryDate: input.entryDate, memo: input.reference,
      sourceType: "payment_account_transfer", sourceId: transfer.id,
      lines: [
        { accountId: from.glAccountId, credit: input.amount },
        { accountId: to.glAccountId, debit: input.amount },
      ],
    });
    await tx.update(paymentAccountTransfers).set({ journalEntryId: entry.id })
      .where(and(eq(paymentAccountTransfers.id, transfer.id), eq(paymentAccountTransfers.businessId, businessId)));
    return { id: transfer.id, journalEntryId: entry.id, replayed: false };
  });
}

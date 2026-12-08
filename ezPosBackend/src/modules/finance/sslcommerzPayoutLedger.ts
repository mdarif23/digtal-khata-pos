import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { chartOfAccounts } from "../../db/schema/chartOfAccounts.js";
import { journalEntries, journalEntryLines } from "../../db/schema/journalEntries.js";
import { paymentAccounts } from "../../db/schema/paymentAccounts.js";
import { posCardCheckouts } from "../../db/schema/posCardCheckouts.js";
import type { sslcommerzSettlementLines } from "../../db/schema/sslcommerzPayouts.js";
import { requireSslcommerzClearingAccount, type DbOrTx, type JournalLineInput } from "../../services/ledger.js";
import { ConflictError } from "../../utils/handleError.js";
import { toPoisha } from "../../utils/money.js";

type Line = typeof sslcommerzSettlementLines.$inferSelect;
type SourceType = "sale" | "sale_due_collection" | "sale_refund";

export function getSslcommerzPostingAccounts(tx: DbOrTx, businessId: number) {
  return tx.select({ id: paymentAccounts.id, name: paymentAccounts.name, glAccountId: paymentAccounts.glAccountId })
    .from(paymentAccounts).innerJoin(chartOfAccounts, and(
      eq(chartOfAccounts.id, paymentAccounts.glAccountId),
      eq(chartOfAccounts.businessId, paymentAccounts.businessId),
    )).where(and(
      eq(paymentAccounts.businessId, businessId), eq(paymentAccounts.isActive, true),
      eq(paymentAccounts.type, "bank"), eq(paymentAccounts.currency, "BDT"),
      eq(chartOfAccounts.type, "asset"), eq(chartOfAccounts.isCash, true),
      isNull(chartOfAccounts.archivedAt),
    )).orderBy(paymentAccounts.name, paymentAccounts.id);
}

export async function buildSslcommerzPostingLines(tx: DbOrTx, input: {
  businessId: number;
  bankGlId: number;
  depositPoisha: number;
  feesPoisha: number;
  lines: Line[];
}): Promise<JournalLineInput[]> {
  const { businessId, bankGlId, depositPoisha, feesPoisha, lines } = input;
  const clearing = await requireSslcommerzClearingAccount(tx, businessId);
  const hasJournal = (line: Line) => new ConflictError(
    `Cannot verify the original ledger line for ${line.kind} ${line.reference}. Review its accounting before posting this payout.`,
  );
  const paymentsAndRefunds = lines.filter((line) => line.kind !== "fee");
  const checkoutIds = paymentsAndRefunds.flatMap((line) => line.matchKey?.startsWith("checkout:") && line.saleId === null
    ? [line.matchKey.slice("checkout:".length)] : []);
  const checkouts = checkoutIds.length ? await tx.select({
    checkoutId: posCardCheckouts.checkoutId, saleId: posCardCheckouts.saleId,
  }).from(posCardCheckouts).where(and(eq(posCardCheckouts.businessId, businessId), inArray(posCardCheckouts.checkoutId, checkoutIds))) : [];
  const saleByCheckout = new Map(checkouts.map((row) => [row.checkoutId, row.saleId]));
  const sources = new Map<SourceType, Set<number>>();
  const expected = paymentsAndRefunds.map((line) => {
    const [kind, key] = line.matchKey?.split(":") ?? [];
    const sourceType: SourceType | null = kind === "checkout" ? "sale"
      : kind === "payment" ? "sale_due_collection" : kind === "refund" ? "sale_refund" : null;
    const id = kind === "checkout" ? (line.saleId ?? saleByCheckout.get(key ?? "")) : Number(key);
    if (!sourceType || !id || !Number.isInteger(id)) throw hasJournal(line);
    const ids = sources.get(sourceType) ?? new Set();
    ids.add(id);
    sources.set(sourceType, ids);
    return { line, sourceType, id };
  });
  const journalLines = expected.length ? await tx.select({
    sourceType: journalEntries.sourceType, sourceId: journalEntries.sourceId,
    accountId: journalEntryLines.accountId, debit: journalEntryLines.debit, credit: journalEntryLines.credit,
    description: journalEntryLines.description, isCash: chartOfAccounts.isCash,
  }).from(journalEntries).innerJoin(journalEntryLines, and(
    eq(journalEntryLines.businessId, journalEntries.businessId), eq(journalEntryLines.entryId, journalEntries.id),
  )).innerJoin(chartOfAccounts, and(
    eq(chartOfAccounts.businessId, journalEntryLines.businessId), eq(chartOfAccounts.id, journalEntryLines.accountId),
  )).where(and(
    eq(journalEntries.businessId, businessId), eq(journalEntries.status, "posted"),
    or(...[...sources].map(([type, ids]) => and(eq(journalEntries.sourceType, type), inArray(journalEntries.sourceId, [...ids])))),
  )) : [];

  // Earlier captures and refunds may already be booked to a cash-like GL
  // account. Reclassify those exact lines in the payout entry before taking
  // the deposit out of clearing, so the bank cannot be recognized twice.
  const legacyByAccount = new Map<number, number>();
  for (const { line, sourceType, id } of expected) {
    const refund = sourceType === "sale_refund";
    const description = refund ? /^Refund to original payment instrument$/
      : sourceType === "sale" ? /^Sale payment \((card|bangla_qr)\)$/
        : /^Due collection \((card|bangla_qr)\)$/;
    const candidates = journalLines.filter((entry) => entry.sourceType === sourceType && entry.sourceId === id
      && description.test(entry.description ?? "") && (entry.accountId === clearing.id || entry.isCash)
      && toPoisha(Number(refund ? entry.credit : entry.debit)) === line.grossPoisha);
    const [original] = candidates;
    if (!original || candidates.length !== 1) throw hasJournal(line);
    if (original.accountId === clearing.id) continue;
    const amount = refund ? -line.grossPoisha : line.grossPoisha;
    legacyByAccount.set(original.accountId, (legacyByAccount.get(original.accountId) ?? 0) + amount);
  }

  const posting: JournalLineInput[] = [];
  let legacyTotal = 0;
  for (const [accountId, poisha] of legacyByAccount) {
    legacyTotal += poisha;
    if (poisha > 0) posting.push({ accountId, credit: poisha / 100, description: "Legacy SSLCommerz receipts reclassified" });
    if (poisha < 0) posting.push({ accountId, debit: -poisha / 100, description: "Legacy SSLCommerz refunds reclassified" });
  }
  if (legacyTotal > 0) posting.push({ accountId: clearing.id, debit: legacyTotal / 100, description: "Legacy receipts moved to clearing" });
  if (legacyTotal < 0) posting.push({ accountId: clearing.id, credit: -legacyTotal / 100, description: "Legacy refunds moved to clearing" });

  posting.push({ accountId: bankGlId, debit: depositPoisha / 100, description: "SSLCommerz merchant deposit" });
  if (feesPoisha > 0) posting.push({ accountCode: "5080", debit: feesPoisha / 100, description: "SSLCommerz settlement fees" });
  posting.push({ accountId: clearing.id, credit: (depositPoisha + feesPoisha) / 100, description: "SSLCommerz payout clears funds in transit" });
  return posting;
}

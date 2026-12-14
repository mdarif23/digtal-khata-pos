import { and, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { sslcommerzPayouts as payouts, sslcommerzSettlementLines as records, type PayoutProvider, type SettlementMatch } from "../../db/schema/sslcommerzPayouts.js";
import type { Tx } from "../../services/audit.js";

type Line = typeof records.$inferSelect;

export async function matchPayoutBalanceOffsets(tx: Tx, businessId: number, payoutId: number, provider: PayoutProvider, lines: Line[], postingDate?: string) {
  const offsets = lines.filter((line) => line.kind === "balance_offset").sort((a, b) => a.id - b.id);
  const results = new Map<number, { status: SettlementMatch; localPoisha: number | null }>();
  if (!offsets.length) return results;
  const references = [...new Set(offsets.map((line) => line.relatedReference!))];
  const origins = await tx.select({ reference: payouts.reference, amount: payouts.carriedPoisha })
    .from(payouts).innerJoin(journalEntries, eq(journalEntries.id, payouts.postedJournalId))
    .where(and(eq(payouts.businessId, businessId), eq(payouts.provider, provider), eq(payouts.nonBankDisposition, "carry_forward"),
      inArray(payouts.reference, references), ne(payouts.id, payoutId), eq(journalEntries.status, "posted"),
      postingDate ? lte(journalEntries.entryDate, postingDate) : undefined));
  const prior = await tx.select({ reference: records.relatedReference, amount: sql<number>`sum(${records.grossPoisha})`.mapWith(Number) })
    .from(records).innerJoin(payouts, eq(payouts.id, records.payoutId))
    .innerJoin(journalEntries, eq(journalEntries.id, payouts.postedJournalId))
    .where(and(eq(records.businessId, businessId), eq(payouts.provider, provider), eq(records.kind, "balance_offset"),
      eq(records.matchStatus, "matched"), inArray(records.relatedReference, references),
      ne(records.payoutId, payoutId), eq(journalEntries.status, "posted")))
    .groupBy(records.relatedReference);
  const used = new Map(prior.map((row) => [row.reference, row.amount]));
  const remaining = new Map(origins.map((row) => [row.reference, Math.max(0, row.amount! - (used.get(row.reference) ?? 0))]));
  for (const line of offsets) {
    const reference = line.relatedReference!;
    const available = remaining.get(reference);
    const status = available === undefined ? "missing" : line.grossPoisha > available ? "amount_mismatch" : "matched";
    if (status === "matched") remaining.set(reference, available! - line.grossPoisha);
    results.set(line.id, { status, localPoisha: available ?? null });
  }
  return results;
}

import { and, eq, exists, inArray, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { journalEntries } from "../../db/schema/journalEntries.js";
import { posCardCheckouts } from "../../db/schema/posCardCheckouts.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { saleRefundAllocations } from "../../db/schema/saleRefundAllocations.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { sslcommerzPayouts, sslcommerzSettlementLines, type SettlementMatch } from "../../db/schema/sslcommerzPayouts.js";
import type { Tx } from "../../services/audit.js";
import { ConflictError } from "../../utils/handleError.js";
import { matchPayoutBalanceOffsets } from "./payoutBalanceOffsets.js";

interface Candidate {
  key: string;
  saleId: number | null;
  poisha: number;
}
type Line = typeof sslcommerzSettlementLines.$inferSelect;
type DisputeMatch = { status: SettlementMatch; paymentKey: string | null; saleId: number | null; localPoisha: number | null };

const bankReference = sql<string | null>`${salePaymentIntents.rawResponse}->>'bank_tran_id'`;

async function loadCandidates(tx: Tx, businessId: number, paymentReferences: string[], refundReferences: string[]) {
  const candidates = new Map<string, Map<string, Candidate>>();
  const add = (kind: "payment" | "refund", reference: string | null, candidate: Candidate) => {
    if (!reference) return;
    const key = `${kind}:${reference}`;
    const entries = candidates.get(key) ?? new Map();
    entries.set(candidate.key, candidate);
    candidates.set(key, entries);
  };

  if (paymentReferences.length) {
    const captures = await tx.select({
      paymentId: salePayments.id, saleId: salePayments.saleId, amount: salePayments.amount,
      checkoutReference: salePaymentIntents.idempotencyKey,
      gatewayReference: salePaymentIntents.providerTxnId,
      paymentReference: salePayments.reference, bankReference,
      checkoutId: posCardCheckouts.checkoutId,
    }).from(salePaymentIntents).innerJoin(salePayments, and(
      eq(salePayments.id, salePaymentIntents.capturedSalePaymentId),
      eq(salePayments.businessId, salePaymentIntents.businessId),
      eq(salePayments.saleId, salePaymentIntents.saleId),
      eq(salePayments.paymentMethod, salePaymentIntents.method),
    )).leftJoin(posCardCheckouts, and(
      eq(posCardCheckouts.businessId, salePaymentIntents.businessId),
      eq(posCardCheckouts.transactionId, salePaymentIntents.idempotencyKey),
      eq(posCardCheckouts.saleId, salePaymentIntents.saleId),
    )).where(and(
      eq(salePaymentIntents.businessId, businessId),
      eq(salePaymentIntents.status, "captured"),
      sql`(${salePaymentIntents.provider} in ('sslcommerz','hosted_sslcommerz') OR ${salePaymentIntents.provider} ~ '^web_[a-f0-9]{24}$')`,
      eq(salePaymentIntents.currency, "BDT"),
      inArray(salePaymentIntents.method, ["card", "bangla_qr","sslcommerz"]),
      or(inArray(salePaymentIntents.idempotencyKey, paymentReferences),
        inArray(salePaymentIntents.providerTxnId, paymentReferences),
        inArray(salePayments.reference, paymentReferences), inArray(bankReference, paymentReferences)),
    ));
    for (const capture of captures) {
      const candidate = {
        key: capture.checkoutId ? `checkout:${capture.checkoutId}` : `payment:${capture.paymentId}`,
        saleId: capture.saleId, poisha: Math.round(capture.amount * 100),
      };
      for (const reference of [capture.checkoutReference, capture.gatewayReference, capture.paymentReference, capture.bankReference]) {
        add("payment", reference, candidate);
      }
    }
    // A verified capture can reach the bank even if the stock hold expired.
    // Use the same identity after Finance later finalizes the checkout.
    const reviewed = await tx.select({
      checkoutId: posCardCheckouts.checkoutId, transactionId: posCardCheckouts.transactionId,
      reference: posCardCheckouts.providerReference, amount: posCardCheckouts.amount,
    }).from(posCardCheckouts).where(and(
      eq(posCardCheckouts.businessId, businessId),
      inArray(posCardCheckouts.status, ["review", "refunded"]),
      isNull(posCardCheckouts.saleId),
      isNotNull(posCardCheckouts.providerReference),
      or(inArray(posCardCheckouts.transactionId, paymentReferences), inArray(posCardCheckouts.providerReference, paymentReferences)),
    ));
    for (const capture of reviewed) {
      const candidate = { key: `checkout:${capture.checkoutId}`, saleId: null, poisha: Math.round(capture.amount * 100) };
      add("payment", capture.transactionId, candidate);
      add("payment", capture.reference, candidate);
    }
  }

  if (refundReferences.length) {
    const allocated = await tx.select({
      id: saleRefundAllocations.id, refundId: saleRefunds.id, method: saleRefunds.refundMethod, saleId: saleRefunds.saleId,
      amount: saleRefundAllocations.amount, reference: saleRefundAllocations.providerRefundId,
    }).from(saleRefundAllocations).innerJoin(saleRefunds, and(
      eq(saleRefunds.businessId, saleRefundAllocations.businessId), eq(saleRefunds.id, saleRefundAllocations.refundId),
    )).innerJoin(salePaymentIntents, and(
      eq(salePaymentIntents.businessId, saleRefundAllocations.businessId), eq(salePaymentIntents.id, saleRefundAllocations.paymentIntentId),
      eq(salePaymentIntents.saleId, saleRefunds.saleId),
    )).where(and(
      eq(saleRefundAllocations.businessId, businessId), eq(saleRefundAllocations.kind, "electronic"),
      inArray(saleRefundAllocations.status, ["completed", "submitted"]),
      inArray(saleRefundAllocations.providerRefundId, refundReferences),
      sql`(${salePaymentIntents.provider} in ('sslcommerz','hosted_sslcommerz') OR ${salePaymentIntents.provider} ~ '^web_[a-f0-9]{24}$')`, eq(salePaymentIntents.currency, "BDT"),
    ));
    for (const refund of allocated) {
      add("refund", refund.reference, {
        key: refund.method === "original_payment" ? `refund:${refund.refundId}` : `refund-allocation:${refund.id}`,
        saleId: refund.saleId, poisha: Math.round(refund.amount * 100),
      });
    }
    const refunds = await tx.select({
      id: saleRefunds.id, saleId: saleRefunds.saleId,
      amount: sql<number>`(${saleRefunds.refundTotal} - ${saleRefunds.receivableReduction})::float8`,
      reference: saleRefunds.providerRefundId,
    }).from(saleRefunds).where(and(
      eq(saleRefunds.businessId, businessId),
      eq(saleRefunds.refundMethod, "original_payment"),
      inArray(saleRefunds.providerRefundId, refundReferences),
      notExists(tx.select({ id: saleRefundAllocations.id }).from(saleRefundAllocations).where(and(
        eq(saleRefundAllocations.businessId, businessId), eq(saleRefundAllocations.refundId, saleRefunds.id),
        eq(saleRefundAllocations.kind, "electronic"),
      ))),
      exists(tx.select({ id: salePaymentIntents.id }).from(salePaymentIntents).where(and(
        eq(salePaymentIntents.businessId, businessId),
        eq(salePaymentIntents.saleId, saleRefunds.saleId),
        eq(salePaymentIntents.status, "captured"),
        sql`(${salePaymentIntents.provider} in ('sslcommerz','hosted_sslcommerz') OR ${salePaymentIntents.provider} ~ '^web_[a-f0-9]{24}$')`,
        eq(salePaymentIntents.currency, "BDT"),
        inArray(salePaymentIntents.method, ["card", "bangla_qr","sslcommerz"]),
        isNotNull(salePaymentIntents.capturedSalePaymentId),
      ))),
    ));
    for (const refund of refunds) {
      if (refund.amount !== null) add("refund", refund.reference, {
        key: `refund:${refund.id}`, saleId: refund.saleId, poisha: Math.round(refund.amount * 100),
      });
    }
    const external = await tx.select({
      id: posCardCheckouts.checkoutId, amount: posCardCheckouts.amount,
      providerAmount: posCardCheckouts.providerAmount, reference: posCardCheckouts.refundReference,
    }).from(posCardCheckouts).where(and(
      eq(posCardCheckouts.businessId, businessId),
      eq(posCardCheckouts.status, "refunded"),
      inArray(posCardCheckouts.refundReference, refundReferences),
    ));
    for (const refund of external) {
      add("refund", refund.reference, {
        key: `review:${refund.id}`, saleId: null,
        poisha: Math.round((refund.providerAmount ?? refund.amount) * 100),
      });
    }
  }
  return candidates;
}

async function matchDisputes(tx: Tx, businessId: number, payoutId: number, lines: Line[]) {
  const results = new Map<number, DisputeMatch>();
  const chargebacks = lines.filter((line) => line.kind === "chargeback");
  const reversals = lines.filter((line) => line.kind === "chargeback_reversal");
  if (!chargebacks.length && !reversals.length) return results;

  const references = chargebacks.flatMap((line) => line.relatedReference ? [line.relatedReference] : []);
  const captures = await loadCandidates(tx, businessId, references, []);
  const parentReferences = reversals.flatMap((line) => line.relatedReference ? [line.relatedReference] : []);
  const keys = [...new Set([...captures.values()].flatMap((matches) => [...matches.keys()]))];
  const records = sslcommerzSettlementLines;
  const historical = await tx.select({ line: records }).from(records)
    .innerJoin(sslcommerzPayouts, eq(sslcommerzPayouts.id, records.payoutId))
    .innerJoin(journalEntries, eq(journalEntries.id, sslcommerzPayouts.postedJournalId))
    .where(and(eq(records.businessId, businessId), ne(records.payoutId, payoutId), eq(records.matchStatus, "matched"),
      eq(journalEntries.status, "posted"), or(
        and(eq(records.kind, "chargeback"), or(inArray(records.reference, parentReferences), inArray(records.relatedPaymentKey, keys))),
        and(eq(records.kind, "chargeback_reversal"), inArray(records.relatedReference, parentReferences)),
      )));

  const charged = new Map<string, number>();
  const recovered = new Map<string, number>();
  const parents = new Map<string, { amount: number; paymentKey: string; saleId: number | null }>();
  for (const { line } of historical) {
    if (line.kind === "chargeback" && line.relatedPaymentKey) {
      charged.set(line.relatedPaymentKey, (charged.get(line.relatedPaymentKey) ?? 0) + line.grossPoisha);
      parents.set(line.reference, { amount: line.grossPoisha, paymentKey: line.relatedPaymentKey, saleId: line.saleId });
    }
    if (line.kind === "chargeback_reversal" && line.relatedReference) {
      recovered.set(line.relatedReference, (recovered.get(line.relatedReference) ?? 0) + line.grossPoisha);
    }
  }

  for (const line of chargebacks) {
    const matches = [...(captures.get(`payment:${line.relatedReference}`)?.values() ?? [])];
    const capture = matches.length === 1 ? matches[0] : undefined;
    const available = capture ? Math.max(0, capture.poisha - (charged.get(capture.key) ?? 0)) : null;
    const status = matches.length > 1 ? "ambiguous" : available === null ? "missing"
      : line.grossPoisha > available ? "amount_mismatch" : "matched";
    if (status === "matched" && capture) {
      charged.set(capture.key, (charged.get(capture.key) ?? 0) + line.grossPoisha);
      parents.set(line.reference, { amount: line.grossPoisha, paymentKey: capture.key, saleId: capture.saleId });
    }
    results.set(line.id, { status, paymentKey: status === "matched" ? capture!.key : null,
      saleId: capture?.saleId ?? null, localPoisha: available });
  }
  for (const line of reversals) {
    const parent = parents.get(line.relatedReference ?? "");
    const available = parent ? Math.max(0, parent.amount - (recovered.get(line.relatedReference!) ?? 0)) : null;
    const status = available === null ? "missing" : line.grossPoisha > available ? "amount_mismatch" : "matched";
    if (status === "matched") recovered.set(line.relatedReference!, (recovered.get(line.relatedReference!) ?? 0) + line.grossPoisha);
    results.set(line.id, { status, paymentKey: status === "matched" ? parent!.paymentKey : null,
      saleId: parent?.saleId ?? null, localPoisha: available });
  }
  return results;
}

export async function assertSslcommerzRelatedEventsStillMatch(tx: Tx, businessId: number, payoutId: number, lines: Line[]) {
  const disputes = await matchDisputes(tx, businessId, payoutId, lines);
  const offsets = await matchPayoutBalanceOffsets(tx, businessId, payoutId, "sslcommerz", lines);
  for (const line of lines) {
    const result = disputes.get(line.id);
    if ((result && (result.status !== "matched" || result.paymentKey !== line.relatedPaymentKey))
      || (offsets.has(line.id) && offsets.get(line.id)?.status !== "matched")) {
      throw new ConflictError(`The evidence for ${line.reference} changed. Reopen approval if needed and rematch the payout.`);
    }
  }
}

export async function matchSslcommerzPayoutInTx(tx: Tx, businessId: number, payoutId: number) {
  const scope = and(eq(sslcommerzSettlementLines.businessId, businessId), eq(sslcommerzSettlementLines.payoutId, payoutId));
  const lines = await tx.select().from(sslcommerzSettlementLines).where(scope).orderBy(sslcommerzSettlementLines.id);
  if (!lines.length) return;
  const candidates = await loadCandidates(tx, businessId,
    lines.filter((line) => line.kind === "payment").map((line) => line.reference),
    lines.filter((line) => line.kind === "refund").map((line) => line.reference));
  const disputes = await matchDisputes(tx, businessId, payoutId, lines);
  const offsets = await matchPayoutBalanceOffsets(tx, businessId, payoutId, "sslcommerz", lines);
  const keys = [...new Set([...candidates.values()].flatMap((entries) => [...entries.keys()]))];
  const used = keys.length ? await tx.select({ key: sslcommerzSettlementLines.matchKey })
    .from(sslcommerzSettlementLines).where(and(
      eq(sslcommerzSettlementLines.businessId, businessId),
      ne(sslcommerzSettlementLines.payoutId, payoutId),
      inArray(sslcommerzSettlementLines.matchKey, keys),
    )) : [];
  const claimed = new Set(used.map((row) => row.key));
  const updates = lines.map((line) => {
    const offset = offsets.get(line.id);
    if (offset) return { id: line.id, match_status: offset.status, match_key: null, sale_id: null,
      local_poisha: offset.localPoisha, related_payment_key: null };
    const dispute = disputes.get(line.id);
    if (dispute) return { id: line.id, match_status: dispute.status, match_key: null, sale_id: dispute.saleId,
      local_poisha: dispute.localPoisha, related_payment_key: dispute.paymentKey };
    const matches = [...(candidates.get(`${line.kind}:${line.reference}`)?.values() ?? [])];
    const candidate = matches.length === 1 ? matches[0] : undefined;
    let status: SettlementMatch;
    if (line.kind === "fee") status = "reported_fee";
    else if (line.kind === "adjustment_debit" || line.kind === "adjustment_credit") status = "reported_adjustment";
    else if (matches.length > 1) status = "ambiguous";
    else if (!candidate) status = "missing";
    else if (candidate.poisha !== line.grossPoisha) status = "amount_mismatch";
    else if (claimed.has(candidate.key)) status = "duplicate";
    else {
      status = "matched";
      claimed.add(candidate.key);
    }
    return {
      id: line.id,
      match_status: status,
      match_key: status === "matched" ? candidate!.key : null,
      sale_id: candidate?.saleId ?? null,
      local_poisha: candidate?.poisha ?? null,
      related_payment_key: null,
    };
  });
  // Clear existing claims first so a re-match can move an allocation within
  // this payout without hitting its own unique constraint. Both updates are
  // protected by the reconciliation transaction's business lock.
  await tx.update(sslcommerzSettlementLines).set({ matchKey: null }).where(scope);
  await tx.execute(sql`
    update ${sslcommerzSettlementLines} as line
       set match_status = matched.match_status, match_key = matched.match_key,
           sale_id = matched.sale_id, local_poisha = matched.local_poisha, related_payment_key = matched.related_payment_key
      from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) as matched(
        id integer, match_status text, match_key text, sale_id integer, local_poisha bigint, related_payment_key text
      )
     where line.id = matched.id and line.business_id = ${businessId} and line.payout_id = ${payoutId}
  `);
}

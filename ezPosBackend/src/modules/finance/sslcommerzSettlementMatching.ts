import { and, eq, exists, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { posCardCheckouts } from "../../db/schema/posCardCheckouts.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { sslcommerzSettlementLines, type SettlementMatch } from "../../db/schema/sslcommerzPayouts.js";
import type { Tx } from "../../services/audit.js";

interface Candidate {
  key: string;
  saleId: number | null;
  poisha: number;
}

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
      eq(salePaymentIntents.provider, "sslcommerz"),
      eq(salePaymentIntents.currency, "BDT"),
      inArray(salePaymentIntents.method, ["card", "bangla_qr"]),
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
    const refunds = await tx.select({
      id: saleRefunds.id, saleId: saleRefunds.saleId, amount: saleRefunds.refundTotal,
      reference: saleRefunds.providerRefundId,
    }).from(saleRefunds).where(and(
      eq(saleRefunds.businessId, businessId),
      eq(saleRefunds.refundMethod, "original_payment"),
      inArray(saleRefunds.providerRefundId, refundReferences),
      exists(tx.select({ id: salePaymentIntents.id }).from(salePaymentIntents).where(and(
        eq(salePaymentIntents.businessId, businessId),
        eq(salePaymentIntents.saleId, saleRefunds.saleId),
        eq(salePaymentIntents.status, "captured"),
        eq(salePaymentIntents.provider, "sslcommerz"),
        eq(salePaymentIntents.currency, "BDT"),
        inArray(salePaymentIntents.method, ["card", "bangla_qr"]),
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

export async function matchSslcommerzPayoutInTx(tx: Tx, businessId: number, payoutId: number) {
  const scope = and(eq(sslcommerzSettlementLines.businessId, businessId), eq(sslcommerzSettlementLines.payoutId, payoutId));
  const lines = await tx.select().from(sslcommerzSettlementLines).where(scope).orderBy(sslcommerzSettlementLines.id);
  if (!lines.length) return;
  const candidates = await loadCandidates(tx, businessId,
    lines.filter((line) => line.kind === "payment").map((line) => line.reference),
    lines.filter((line) => line.kind === "refund").map((line) => line.reference));
  const keys = [...new Set([...candidates.values()].flatMap((entries) => [...entries.keys()]))];
  const used = keys.length ? await tx.select({ key: sslcommerzSettlementLines.matchKey })
    .from(sslcommerzSettlementLines).where(and(
      eq(sslcommerzSettlementLines.businessId, businessId),
      ne(sslcommerzSettlementLines.payoutId, payoutId),
      inArray(sslcommerzSettlementLines.matchKey, keys),
    )) : [];
  const claimed = new Set(used.map((row) => row.key));
  const updates = lines.map((line) => {
    const matches = [...(candidates.get(`${line.kind}:${line.reference}`)?.values() ?? [])];
    const candidate = matches.length === 1 ? matches[0] : undefined;
    let status: SettlementMatch;
    if (line.kind === "fee") status = "reported_fee";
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
    };
  });
  // Clear existing claims first so a re-match can move an allocation within
  // this payout without hitting its own unique constraint. Both updates are
  // protected by the reconciliation transaction's business lock.
  await tx.update(sslcommerzSettlementLines).set({ matchKey: null }).where(scope);
  await tx.execute(sql`
    update ${sslcommerzSettlementLines} as line
       set match_status = matched.match_status, match_key = matched.match_key,
           sale_id = matched.sale_id, local_poisha = matched.local_poisha
      from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) as matched(
        id integer, match_status text, match_key text, sale_id integer, local_poisha bigint
      )
     where line.id = matched.id and line.business_id = ${businessId} and line.payout_id = ${payoutId}
  `);
}

import { and, eq } from "drizzle-orm";
import { salePayments } from "../../db/schema/salePayments.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { posCardCheckouts } from "../../db/schema/posCardCheckouts.js";
import { recordAuditInTx } from "../../services/audit.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import type { DbTransaction } from "../purchases/purchase.types.js";
import type { CreateSalePayload } from "./schemas/sales.schema.js";
import type { CreateSaleOptions } from "./sales.service.js";

interface TenderPosting {
  businessId: number;
  saleId: number;
  customerId: CreateSalePayload["customerId"];
  cashierUserId: number | null;
  receivedPayments: CreateSalePayload["payments"];
  hostedCard: CreateSaleOptions["hostedCard"];
}

// The caller has already locked the checkout and validated its total. A captured
// intent must point to the specific tender row inserted by this transaction.
export async function postTendersInTx(tx: DbTransaction, input: TenderPosting) {
  const { businessId, saleId, customerId, cashierUserId, receivedPayments, hostedCard } = input;
  const paymentInsert = tx.insert(salePayments).values(
    receivedPayments.map((payment) => {
      if (payment.amount === undefined) {
        throw new NotFoundError("payment amount not found");
      }
      return {
        businessId,
        saleId,
        customerId,
        amount: payment.amount,
        paymentMethod: payment.method,
        reference:
          payment.method === "cash" || payment.method === "gift_card"
            ? null
            : payment.reference?.trim() || null,
        tendered:
          payment.method === "cash" ? (payment.tendered ?? null) : null,
      };
    }),
  );

  if (hostedCard) {
    const card = hostedCard;
    const inserted = await paymentInsert.returning({ id: salePayments.id, method: salePayments.paymentMethod });
    const payment = inserted.find(row => row.method === card.paymentMethod);
    if (!payment) throw new ConflictError("The verified card payment could not be recorded.");
    await tx.insert(salePaymentIntents).values({
      businessId,
      saleId,
      provider: "sslcommerz",
      method: card.paymentMethod,
      amount: card.amount,
      status: "captured",
      idempotencyKey: card.transactionId,
      providerTxnId: card.bankReference,
      providerSessionId: card.providerInvoiceId,
      capturedSalePaymentId: payment.id,
    });
    await tx.update(posCardCheckouts)
      .set({
        saleId, status: "completed", gatewayUrl: null, qrPayload: null,
        ...(card.reviewActorId ? { reviewedBy: card.reviewActorId, reviewedAt: new Date() } : {}),
      })
      .where(and(
        eq(posCardCheckouts.businessId, businessId),
        eq(posCardCheckouts.checkoutId, card.checkoutId),
      ));
    await recordAuditInTx(tx, {
      businessId,
      actorUserId: card.reviewActorId ?? cashierUserId,
      action: card.reviewActorId ? "sale.card_checkout_review_completed" : "sale.card_checkout_completed",
      entityType: "sale",
      entityId: saleId,
      metadata: { checkoutId: card.checkoutId, transactionId: card.transactionId, amount: card.amount },
    });
  } else {
    await paymentInsert;
  }
}

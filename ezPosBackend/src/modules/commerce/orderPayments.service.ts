import {salePaymentIntents} from "../../db/schema/salePaymentIntents.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { recordGatewayFailure } from "../storefronts/sellability.js";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { onlineOrderPayments } from "../../db/schema/onlineOrderPayments.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { sales } from "../../db/schema/sales.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { getPaymentProvider } from "../../services/payments/index.js";
import { env } from "../../config/env.js";
import {
  cancelOnlineOrderInTx,
  confirmOnlineOrderInTx,
  type CreateOnlineOrderInput,
  createOnlineOrder,
} from "./orders.service.js";

/**
 * Online-order gateway payments (stage 5). Mirrors the subscription
 * payment core's rules:
 *
 * - One payment row per order (idempotency_key = `ord-<saleId>`); retries
 *   reset the SAME row so the gateway sees one stable tran_id.
 * - THE rule: an order is never marked paid because a browser landed on a
 *   success page. Success happens only inside `verifyOrderPayment` after
 *   SERVER-side gateway validation AND an amount match. Both the IPN
 *   callback and the post-redirect verify funnel into that one
 *   transactional, idempotent core.
 * - On success: sale_payments ledger row + payment_status=paid + order
 *   confirmation (FIFO stock consumption) — one transaction.
 *
 * Unpaid orders stay `pending` with active reservations; the existing
 * reservation-expiry sweep cancels abandoned ones and releases stock.
 */

export interface InitiatedOrderPayment {
  saleId: number;
  invoiceNumber: string;
  paymentId: number;
  amount: number;
  deliveryFee: number;
  currency: string;
  gatewayUrl: string;
}

function orderTranId(saleId: number): string {
  return `ord-${saleId}`;
}

export async function initiateOrderPayment(
  input: CreateOnlineOrderInput & { storefrontId: number; returnOrigin: string },
): Promise<InitiatedOrderPayment> {
  const order = await createOnlineOrder(input);

  const provider = getPaymentProvider();
  const idempotencyKey = orderTranId(order.saleId);

  const result = await db.transaction(async (tx) => {
    const [sale] = await tx
      .select({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,
        finalTotal: sales.finalTotal,gatewayExpiresAt:sales.gatewayExpiresAt,
        paymentStatus: sales.paymentStatus,
        status: sales.status,
      })
      .from(sales)
      .where(
        and(eq(sales.id, order.saleId), eq(sales.businessId, input.businessId)),
      )
      .for("update");
    if (!sale) throw new NotFoundError("Order not found.");
    if (sale.paymentStatus === "paid") {
      throw new ConflictError("This order is already paid.");
    }
    if (sale.status !== "pending" || !sale.gatewayExpiresAt || sale.gatewayExpiresAt.getTime()<=Date.now()) {
      throw new BadRequestError("This order can no longer be paid online.");
    }

    // One payment row per order: reuse on retry (reset a failure), block
    // after success (handled above via the sale's paid status).
    const [existing] = await tx
      .select({
        id: onlineOrderPayments.id,
        status: onlineOrderPayments.status,
      })
      .from(onlineOrderPayments)
      .where(eq(onlineOrderPayments.idempotencyKey, idempotencyKey))
      .for("update");

    const amount = Number(sale.finalTotal ?? 0);
    const gatewayInput = {
      tranId: idempotencyKey,
      amount,
      currency: "BDT",
      customer: input.customer,
      description: `Order ${sale.invoiceNumber} — ${input.channel === "woocommerce" ? "WooCommerce" : "storefront"}`,
      // Post-payment the shopper lands back on THEIR storefront; the
      // renderer then triggers the server-side verification. The redirect
      // itself never marks anything paid.
      urls: {
        success: `${input.returnOrigin}/orders/pay/return?sale=${sale.id}`,
        fail: `${input.returnOrigin}/orders/pay/return?sale=${sale.id}&outcome=fail`,
        cancel: `${input.returnOrigin}/orders/pay/return?sale=${sale.id}&outcome=cancel`,
      },
      ipnUrl: `${env.backendUrl}/api/payments/ipn`,
    };

    let paymentId: number;
    if (existing && existing.status === "succeeded") {
      throw new ConflictError("This order is already paid.");
    }
    if (existing) {
      await tx
        .update(onlineOrderPayments)
        .set({
          status: "pending",
          provider: provider.name,
          amount,
          sessionId: null,
          valId: null,
          gatewayReference: null,
          verifiedAt: null,
        })
        .where(eq(onlineOrderPayments.id, existing.id));
      paymentId = existing.id;
    } else {
      const [created] = await tx
        .insert(onlineOrderPayments)
        .values({
          businessId: input.businessId,
          storefrontId: input.storefrontId,
          saleId: sale.id,
          idempotencyKey,
          provider: provider.name,
          amount,
          status: "pending",
        })
        .returning({ id: onlineOrderPayments.id });
      if (!created) throw new Error("Payment insert returned no row.");
      paymentId = created.id;
    }

    const session = await provider.initiateSession({
      ...gatewayInput,
      customer: {
        name: input.customer.name,
        email: input.customer.email ?? "shopper@ezpos.store",
        phone: input.customer.phone ?? null,
      },
    }).catch(() => null);
    if (!session) {
      recordGatewayFailure(input.storefrontId);
      // Preserve an existing session on retry. Never release a hold that may already be paying.
      if (existing) throw new BadRequestError("Online payment is unavailable. Check your existing payment before retrying.");
      await tx.update(onlineOrderPayments).set({status:"failed"}).where(eq(onlineOrderPayments.id,paymentId));
      await cancelOnlineOrderInTx(tx,input.businessId,sale.id,"Gateway session unavailable",{actorType:"system"});
      return null;
    }

    await tx
      .update(onlineOrderPayments)
      .set({ sessionId: session.sessionId })
      .where(eq(onlineOrderPayments.id, paymentId));

    return {
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      paymentId,
      amount,
      deliveryFee: order.deliveryFee,
      currency: "BDT" as const,
      gatewayUrl: session.gatewayUrl,
    };
  });
  if (!result) throw new ConflictError("Online payment is temporarily unavailable. Choose another payment method or retry in a minute.","GATEWAY_UNAVAILABLE");
  return result;
}

export interface OrderPaymentVerification {
  paid: boolean;
  saleId: number;
  invoiceNumber: string;
  amount: number;
  status: string;
  message: string;
}

/**
 * THE verify core. `valId` comes from the gateway's redirect query or IPN —
 * always validated server-side. Idempotent: repeated/concurrent calls with
 * the same val_id return the already-paid result.
 */
export async function verifyOrderPayment(options: {
  storefrontId?: number;
  tranId: string;
  valId: string;
}): Promise<OrderPaymentVerification> {
  const provider = getPaymentProvider();
  const outcome = await provider.verifyPayment({ valId: options.valId });

  return db.transaction(async (tx) => {
    const [session] = await tx.select({saleId:onlineOrderPayments.saleId,businessId:onlineOrderPayments.businessId}).from(onlineOrderPayments).where(eq(onlineOrderPayments.idempotencyKey,options.tranId));
    if (!session) {
      throw new NotFoundError("No payment session matches this order.");
    }

    const [sale] = await tx
      .select({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,
        status: sales.status,
        paymentStatus: sales.paymentStatus,
        finalTotal: sales.finalTotal,
        gatewayExpiresAt:sales.gatewayExpiresAt, dueAmount: sales.dueAmount,
        customerId: sales.customerId,
      })
      .from(sales)
      .where(
        and(
          eq(sales.id, session.saleId),
          eq(sales.businessId, session.businessId),
        ),
      )
      .for("update");

    if (!sale) {
      throw new NotFoundError("Order not found for this payment.");
    }

    const [payment]=await tx.select().from(onlineOrderPayments).where(eq(onlineOrderPayments.idempotencyKey,options.tranId)).for("update");
    if(!payment || (options.storefrontId !== undefined && payment.storefrontId !== options.storefrontId)) throw new NotFoundError("Payment missing.");
    if (payment.status==="succeeded" && sale.status==="cancelled") return {
      paid:false,saleId:sale.id,invoiceNumber:sale.invoiceNumber,amount:payment.amount,status:"cancelled",
      message:"Payment received after cancellation. Contact the store for the refund status."
    };
    if (payment.status === "succeeded") {
      return {
        paid: true,
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        amount: Number(sale.finalTotal ?? 0),
        status: sale.status,
        message: "This order is already paid.",
      };
    }

    if (!outcome.valid) {
      if (payment.status==="cancelled" || outcome.status==="UNREACHABLE") throw new BadRequestError("Payment is cancelled or temporarily unverifiable.");
      await tx
        .update(onlineOrderPayments)
        .set({ status: "failed" })
        .where(eq(onlineOrderPayments.id, payment.id));
      return {
        paid: false,
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        amount: Number(sale.finalTotal ?? 0),
        status: sale.status,
        message: "The payment could not be verified with the gateway.",
      };
    }

    // Amount match: the gateway-reported amount (when the provider returns
    // one) must equal our stored amount.
    if (
      outcome.currency !== payment.currency || outcome.amount === null || !Number.isFinite(outcome.amount) ||
      (provider.name!=="mock" && outcome.raw.tran_id !== options.tranId) ||
      (provider.name==="mock" && options.valId.startsWith("MOCK-VALID-T-") && !options.valId.startsWith("MOCK-VALID-T-"+options.tranId+"-")) ||
      Math.abs(outcome.amount - Number(payment.amount)) > 0.001
    ) {
      await tx
        .update(onlineOrderPayments)
        .set({ status: "failed" })
        .where(eq(onlineOrderPayments.id, payment.id));
      throw new BadRequestError(
        "The gateway-reported amount does not match this order.",
      );
    }

    const receipt={status:"succeeded",valId:options.valId,gatewayReference:outcome.transactionId,verifiedAt:new Date()};
    await tx.update(onlineOrderPayments).set(receipt).where(eq(onlineOrderPayments.id,payment.id));
    // Preserve a verified capture even if order confirmation must roll back.
    const review = async (reason:string) => {
      if(sale.status==="pending") await cancelOnlineOrderInTx(tx,payment.businessId,sale.id,reason,{actorType:"system"});
      await recordOrderEventInTx(tx,{businessId:payment.businessId,saleId:sale.id,eventType:"capture_review",
        actorType:"system",note:reason,metadata:{amount:payment.amount,reference:outcome.transactionId,paymentId:payment.id}});
      return {paid:false,saleId:sale.id,invoiceNumber:sale.invoiceNumber,amount:payment.amount,status:"cancelled",
        message:"Payment received but the order cannot be fulfilled. Contact the store for refund review."};
    };
    if(sale.status==="cancelled" || (sale.gatewayExpiresAt && sale.gatewayExpiresAt.getTime()<=Date.now()))
      return review("Payment verified after cancellation or expiry. Reconcile the capture.");
    if(sale.status!=="pending" || Number(sale.finalTotal)!==payment.amount || sale.paymentStatus==="paid")
      throw new ConflictError("Review existing order payment before posting.");
    try {
      return await tx.transaction(async (tx)=>{
    // Ledger + order in ONE transaction: sale_payments row (per-business
    // reference uniqueness applies), sale paid, then FIFO stock consumption
    // via the shared confirm workflow. gatewayFee stays 0 unless the
    // provider surface reports a processor fee (SSLCommerz does not).
    const [posted]=await tx.insert(salePayments).values({
      businessId: payment.businessId,
      saleId: sale.id,
      customerId: sale.customerId,
      amount: Number(payment.amount),
      paymentMethod: "sslcommerz",
      reference: outcome.transactionId ?? options.valId,
      gatewayFee: 0,
      notes: `Online payment via ${payment.provider} (val_id ${options.valId})`,
    }).returning({id:salePayments.id});
    // A source for the existing refund allocator, never a second receipt.
    const bank=provider.name==="mock"?outcome.transactionId:outcome.raw.bank_tran_id;
    if(!posted) throw new Error("Missing payment receipt.");
    await tx.insert(salePaymentIntents).values({
      businessId:payment.businessId,saleId:sale.id,amount:payment.amount,method:"sslcommerz",
      status:"captured",provider:"hosted_"+provider.name,capturedSalePaymentId:posted.id,
      idempotencyKey:payment.idempotencyKey,providerTxnId:typeof bank==="string" && bank.length<=120 ? bank:null,
    });
    await tx
      .update(sales)
      .set({ paymentStatus: "paid", dueAmount: 0 })
      .where(eq(sales.id, sale.id));

    await confirmOnlineOrderInTx(tx,payment.businessId,sale.id,{gatewayVerified:true,paymentMode:"prepaid"});
    return {
      paid: true,
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      amount: Number(payment.amount),
      status: "completed",
      message: "Payment verified. The order is confirmed.",
    };
      });
    } catch(error) {
      if(error instanceof ConflictError || (error instanceof Error && /stock|inventory|batch|reservation/i.test(error.message)))
        return review("Payment verified but stock confirmation failed. Reconcile the capture.");
      throw error;
    }
  });
}

/**
 * Gateway IPN entry point for ORDER payments (tran_id `ord-…`). The IPN
 * payload is form-urlencoded; every field is verified server-side — the
 * IPN's own status field is never trusted.
 */
export async function handleOrderPaymentIpn(payload: {
  tranId: string;
  valId: string;
}): Promise<{ handled: boolean; paid: boolean }> {
  try {
    const result = await verifyOrderPayment({
      tranId: payload.tranId,
      valId: payload.valId,
    });
    return { handled: true, paid: result.paid };
  } catch (err) {
    // Unknown tran ids and invalid val_ids must not crash the IPN endpoint —
    // the gateway retries otherwise.
    console.error("Order payment IPN handling failed:", err);
    return { handled: false, paid: false };
  }
}

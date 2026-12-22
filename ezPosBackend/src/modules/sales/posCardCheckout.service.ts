import { resolvePack } from "../auth/advancedBaskets.js";
import { InvalidInvoiceCode } from "../../services/payments/sslcommerzBanglaQr.js";
import { hasClearPaymentRisk } from "../../services/payments/provider.js";
import { randomBytes } from "node:crypto";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { env } from "../../config/env.js";
import { customers } from "../../db/schema/customers.js";
import { db } from "../../db/schema/index.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { posCardCheckouts, type QuotationClaim, type VerifiedCheckoutMethod } from "../../db/schema/posCardCheckouts.js";
import type { GatewaySessionInput } from "../../services/payments/provider.js";
import { resolveIntentProvider } from "../../services/payments/saleProviders.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { isCardStockHoldConflict } from "../../utils/safeError.js";
import { releaseCardStockInTx, reserveCardStockInTx } from "./posCardStockHolds.js";
import { createSale, getSaleReceipt, type TradeOperation } from "./sales.service.js";
import { createSalePayloadSchema, type CreateSalePayload } from "./schemas/sales.schema.js";

type Checkout = typeof posCardCheckouts.$inferSelect;
export const cardCallbackPath = "/api/sales/card-checkout/callback";
const CARD_HOLD_MS = 15 * 60_000;

export function checkoutScope(businessId: number, checkoutId: string) {
  return and(eq(posCardCheckouts.businessId, businessId), eq(posCardCheckouts.checkoutId, checkoutId));
}

export async function getCardCheckout(businessId: number, locationId: number, checkoutId: string) {
  const [checkout] = await db.select().from(posCardCheckouts).where(and(
    checkoutScope(businessId, checkoutId),
    eq(posCardCheckouts.locationId, locationId),
  )).limit(1);
  if (!checkout) throw new NotFoundError("Verified checkout not found at this location.");
  return checkout;
}

export async function cardCheckoutView(checkout: Checkout) {
  const holdExpired = checkout.holdExpiresAt !== null && checkout.holdExpiresAt.getTime() <= Date.now();
  return {
    checkoutId: checkout.checkoutId,
    paymentMethod: checkout.paymentMethod,
    amount: checkout.amount,
    status: checkout.status,
    transactionId: checkout.transactionId,
    gatewayUrl: checkout.status === "pending" && !holdExpired ? checkout.gatewayUrl : null,
    qrPayload: checkout.status === "pending" && !holdExpired ? checkout.qrPayload : null,
    holdExpiresAt: checkout.holdExpiresAt,
    holdExpired,
    receipt: checkout.saleId ? await getSaleReceipt(checkout.businessId, checkout.saleId) : null,
  };
}

export async function startCardCheckout(input: {
  businessId: number;
  locationId: number;
  cashierId: number;
  terminalId: number | null;
  origin: string;
  checkoutId: string;
  paymentMethod: VerifiedCheckoutMethod;
  payload: CreateSalePayload;
  allowBelowMinimum: boolean;
  native?: {shiftId: number; cash: number; operation: TradeOperation; quotation?:QuotationClaim; canOverride?:boolean};
}) {
  const { businessId, locationId, cashierId, terminalId, checkoutId, payload, origin, allowBelowMinimum, paymentMethod } = input;
  const scope = checkoutScope(businessId, checkoutId);
  const replay = async () => {
    const previous = await getCardCheckout(businessId, locationId, checkoutId);
    if (previous.paymentMethod !== paymentMethod) {
      throw new ConflictError("Check the existing payment before changing the payment method.");
    }
    return previous;
  };
  const [existing] = await db.select().from(posCardCheckouts).where(scope);
  if (existing) return replay();

  const resolved = await resolveIntentProvider(businessId, "sslcommerz");
  const isBanglaQr = paymentMethod === "bangla_qr";
  if ("error" in resolved || !(isBanglaQr ? resolved.posBanglaQr : resolved.posHostedCard)) {
    throw new BadRequestError("This verified payment method is unavailable for this business.");
  }

  // Reuse the sale engine's pricing and pre-insert checks. The sentinel rolls
  // back any in-transaction changes, including a consumed manager approval.
  let amount = 0;
  let deliveryFee = 0;
  let demand: ReadonlyMap<number, number> = new Map();
  const selected = input.native ? payload.items.filter(i => i.batchId || i.serialNumbers?.length) : [];
  const stopAfterPricing = new Error("Card checkout preflight complete.");
  try {
    await createSale(businessId, locationId, cashierId, payload, terminalId, {
      allowBelowMinimum,
      ...(input.native && selected.length && {
        desktopShift:input.native.shiftId,verifiedTracking:true,installedOverride:input.native.canOverride===true,
      }),
      ...(input.native?.quotation && {desktopShift:input.native.shiftId,quotationTracking:true,quotationPacks:input.native.quotation.packs,installedOverride:input.native.canOverride===true}),
      checkCardTotal: (total, stockDemand, fee) => {
        amount = total;
        deliveryFee = fee;
        demand = stockDemand;
        throw stopAfterPricing;
      },
    });
  } catch (error) {
    if (error !== stopAfterPricing) throw error;
  }
  if (amount <= 0) throw new ConflictError("Verified checkout requires an unpaid cart with a positive total.");
  const total = amount;
  if (input.native) {
    amount = Math.round((total - input.native.cash) * 100) / 100;
    if (amount <= 0 || payload.reviewedTotal !== total ||
        (payload.payments[1]?.amount ?? 0) !== input.native.cash) {
      throw new ConflictError("Review the verified payment and cash amounts.");
    }
  }
  if (payload.payments[0]?.amount !== amount) {
    throw new ConflictError("The cart total changed. Review the new total before paying.");
  }
  if (isBanglaQr && (amount < 10 || amount > 500_000)) {
    throw new BadRequestError("SSLCommerz Bangla QR supports amounts from ৳10 to ৳500,000.");
  }

  const buyer = payload.customerId === null ? undefined : (await db.select({
    name: customers.name, email: customers.email, phone: customers.phone,
  }).from(customers).where(and(eq(customers.businessId, businessId), eq(customers.id, payload.customerId))))[0];
  const customer = {
    name: buyer?.name ?? "Walk-in customer",
    email: buyer?.email || resolved.posCheckoutEmail || "pos@ezpos.local",
    phone: buyer?.phone || resolved.posCheckoutPhone || null,
  };
  if (isBanglaQr && (!customer.phone || (!buyer?.email && !resolved.posCheckoutEmail))) {
    throw new BadRequestError("Bangla QR needs a customer or configured merchant contact email and phone.");
  }

  const transactionId = `POS${randomBytes(12).toString("hex")}`;
  const checkout = await db.transaction(async (tx) => {
    await input.native?.operation.lock(tx);
    const expiresAt = new Date(Date.now() + CARD_HOLD_MS);
    const [created] = await tx.insert(posCardCheckouts).values({
      businessId, locationId, cashierId, terminalId, checkoutId, transactionId,
      payload: { ...payload, ...(input.native && { nativeShift: input.native.shiftId }),
        ...(input.native?.quotation && {nativeQuotation:input.native.quotation}),
        ...(payload.delivery?.zoneId && { confirmedDeliveryFee: deliveryFee }) },
      origin, amount, paymentMethod,
      allowBelowMinimum: allowBelowMinimum ? 1 : 0, holdExpiresAt: expiresAt,
    }).onConflictDoNothing({ target: [posCardCheckouts.businessId, posCardCheckouts.checkoutId] }).returning();
    if (!created) return null;
    await reserveCardStockInTx(tx, { businessId, locationId, checkoutId, expiresAt, demand, selected });
    await input.native?.operation.commit(tx, { transactionId, providerAmount: amount });
    return created;
  });
  // Only the request that inserted the row can start a provider session.
  if (!checkout) return replay();

  const callback = new URL(cardCallbackPath, env.backendUrl);
  const callbackWithId = new URL(callback);
  callbackWithId.searchParams.set("tran", transactionId);
  try {
    const gatewayInput: GatewaySessionInput = {
      tranId: transactionId,
      amount,
      currency: "BDT",
      cardOnly: !isBanglaQr,
      customer,
      description: isBanglaQr ? "Point-of-sale Bangla QR purchase" : "Point-of-sale card purchase",
      urls: { success: callbackWithId.href, fail: callbackWithId.href, cancel: callbackWithId.href },
      ipnUrl: callback.href,
    };
    if (isBanglaQr) {
      const session = await resolved.provider.initiateBanglaQr?.(gatewayInput);
      if (!session) throw new Error("SSLCommerz Bangla QR invoice is unavailable.");
      await db.update(posCardCheckouts).set({ qrPayload: session.qrPayload, providerInvoiceId: session.invoiceId })
        .where(and(scope, eq(posCardCheckouts.status, "pending")));
    } else {
      const session = await resolved.provider.initiateSession(gatewayInput);
      const gateway = new URL(session.gatewayUrl);
      if (gateway.protocol !== "https:" || !["sandbox.sslcommerz.com", "securepay.sslcommerz.com"].includes(gateway.host)) {
        throw new Error("Unexpected SSLCommerz checkout URL.");
      }
      await db.update(posCardCheckouts).set({ gatewayUrl: gateway.href })
        .where(and(scope, eq(posCardCheckouts.status, "pending")));
    }
  } catch (error) {
    // The provider may have accepted the transaction before a timeout.
    // Only a rejected QR that never reached the customer can close here.
    if (error instanceof InvalidInvoiceCode) {
      await closeUnpaidCheckout(checkout, "failed", isNull(posCardCheckouts.gatewayUrl), isNull(posCardCheckouts.providerInvoiceId));
    }
  }
  return getCardCheckout(businessId, locationId, checkoutId);
}

export async function findCardCheckoutByTransaction(transactionId: string) {
  const [checkout] = await db.select().from(posCardCheckouts)
    .where(eq(posCardCheckouts.transactionId, transactionId)).limit(1);
  return checkout;
}

export async function reconcileCardCheckout(checkout: Checkout, validationId?: string) {
  if (checkout.status === "completed" || checkout.status === "refunded") return checkout;
  const { businessId, checkoutId, transactionId } = checkout;
  const scope = checkoutScope(businessId, checkoutId);
  const resolved = await resolveIntentProvider(businessId, "sslcommerz");
  if ("error" in resolved) throw new ConflictError(resolved.error);
  const { provider } = resolved;

  if (!validationId) {
    const lookup = checkout.paymentMethod === "bangla_qr"
      ? (checkout.providerInvoiceId ? await provider.lookupBanglaQr?.(checkout.providerInvoiceId, transactionId) : await provider.lookupPayment?.(transactionId))
      : await provider.lookupPayment?.(transactionId);
    validationId = lookup?.validationId;
    if (!validationId && lookup?.status) {
      await closeUnpaidCheckout(checkout, lookup.status);
    }
  }
  if (!validationId) return getCardCheckout(businessId, checkout.locationId, checkoutId);

  const payment = await provider.verifyPayment({ valId: validationId });
  if (!payment.valid || payment.raw.tran_id !== transactionId) {
    return getCardCheckout(businessId, checkout.locationId, checkoutId);
  }
  const bankReference = payment.raw.bank_tran_id;
  const matchesCheckout = payment.amount === checkout.amount && payment.currency === "BDT"
    && (payment.raw.currency_type == null || payment.raw.currency_type === "BDT")
    && typeof bankReference === "string" && bankReference.trim().length >= 6 && bankReference.length <= 100;
  const supportedCard = ["VISA", "MASTER", "MASTERCARD", "AMEX"].includes(String(payment.raw.card_brand).toUpperCase());
  const clearRisk = hasClearPaymentRisk(payment.raw.risk_level);
  const verifiedReference = matchesCheckout && (checkout.paymentMethod === "bangla_qr" || supportedCard) && clearRisk
    ? bankReference.trim() : null;
  const blockedReason = verifiedReference ? null : "provider_details";

  // Keep a confirmed provider outcome recoverable even if sale finalization
  // fails due to inventory, pricing or an unavailable database transaction.
  const recorded = await db.transaction(async (tx) => {
    const [updated] = await tx.update(posCardCheckouts)
      .set({
        status: "review", providerReference: verifiedReference, gatewayUrl: null, qrPayload: null,
        verifiedAt: new Date(), reviewReason: blockedReason,
        providerAmount: payment.amount !== null && Number.isFinite(payment.amount)
          && Math.abs(payment.amount) <= 99_999_999.99 ? payment.amount : null,
      })
      .where(and(scope, inArray(posCardCheckouts.status, ["pending", "failed", "cancelled", "review"]),
        isNull(posCardCheckouts.providerReference)))
      .returning();
    if (updated && blockedReason) await releaseCardStockInTx(tx, businessId, checkoutId);
    return updated;
  });
  const recovered = recorded ?? await getCardCheckout(businessId, checkout.locationId, checkoutId);
  if (!verifiedReference || recovered.status !== "review" || recovered.providerReference !== verifiedReference
    || recovered.reviewReason) return recovered;
  return finalizeVerifiedCardCheckout(recovered);
}

// A provider claim has no five-minute web timeout. Only its own checkout
// may release or consume it, even if a late callback follows cancellation.
function claimScope(c:Checkout,q:QuotationClaim) {
  return sql`business_id=${c.businessId} AND location_id=${c.locationId} AND id=${q.id}
    AND status='converting' AND converted_sale_id IS NULL AND converted_claimed_at IS NULL
    AND updated_at::text=${q.version} AND grand_total=${q.total}`;
}

export async function releaseQuotationClaim(tx:Tx,c:Checkout){
  const q=c.payload.nativeQuotation;
  if(q) await tx.execute(sql`UPDATE quotations SET status=${q.prior}, updated_at=clock_timestamp()
    WHERE ${claimScope(c,q)}`);
}

async function closeUnpaidCheckout(checkout: Checkout, status: "failed" | "cancelled", ...conditions: SQL[]) {
  await db.transaction(async (tx) => {
    const [updated] = await tx.update(posCardCheckouts).set({ status, gatewayUrl: null, qrPayload: null })
      .where(and(checkoutScope(checkout.businessId, checkout.checkoutId),
        eq(posCardCheckouts.status, "pending"), ...conditions))
      .returning({ id: posCardCheckouts.checkoutId });
    if (updated) {
      await releaseCardStockInTx(tx, checkout.businessId, checkout.checkoutId);
      await releaseQuotationClaim(tx,checkout);
    }
  });
}

export async function finalizeVerifiedCardCheckout(checkout: Checkout, reviewActorId?: number) {
  const { businessId, checkoutId, transactionId, providerReference } = checkout;
  if (checkout.status !== "review" || !providerReference) {
    throw new ConflictError("This payment cannot be retried. Review it with SSLCommerz first.");
  }
  const q=checkout.payload.nativeQuotation;
  const shift = checkout.payload.nativeShift;
  const cash = shift ? checkout.payload.payments[1]?.amount ?? 0 : 0;
  try {
    await createSale(businessId, checkout.locationId, checkout.cashierId,
      createSalePayloadSchema.parse({
        ...checkout.payload,
        payments: [{ method: checkout.paymentMethod, amount: checkout.amount, reference: providerReference },
          ...(cash ? [{method:"cash",amount:cash,tendered:cash}] : [])],
      }),
      checkout.terminalId,
      {
        allowBelowMinimum: checkout.allowBelowMinimum === 1,
        ...(shift && {desktopShift: shift,
          verifiedTracking:checkout.payload.items.some(i => i.batchId || i.serialNumbers?.length)}),
        ...(q && {
          quotationTracking:true,quotationPacks:q.packs,
          event:{
            async lock(tx:Tx) {
              for(const pack of q.packs??[]) {
                if(await resolvePack(tx,businessId,pack)!==pack.unit)
                  throw new ConflictError("Quotation package changed. Review the verified payment.");
              }
              if(!(await tx.execute(sql`SELECT id FROM quotations WHERE ${claimScope(checkout,q)} FOR UPDATE`)).rowCount)
                throw new ConflictError("This payment no longer owns the quotation. Review the original transaction.");
            },
            async commit(tx:Tx,sale:{id:number;finalTotal:unknown}) {
              if(Number(sale.finalTotal)!==q.total) throw new ConflictError("Quotation total changed.");
              await tx.execute(sql`UPDATE quotations SET status='converted',converted_sale_id=${sale.id},
                converted_at=now(),updated_at=now() WHERE ${claimScope(checkout,q)}`);
              await recordAuditInTx(tx,{businessId,actorUserId:checkout.cashierId,action:"quotation.converted",
                entityType:"quotation",entityId:q.id,metadata:{saleId:sale.id,quoteNumber:q.number,grandTotal:q.total,checkoutId}});
            },
          },
        }),
        hostedCard: {
          cash, checkoutId, amount: checkout.amount, bankReference: providerReference, transactionId,
          paymentMethod: checkout.paymentMethod, providerInvoiceId: checkout.providerInvoiceId,
          deliveryFee: checkout.payload.confirmedDeliveryFee,
          ...(reviewActorId === undefined ? {} : { reviewActorId }),
        },
      });
  } catch (error) {
    const reviewReason = error instanceof ConflictError && error.code === "POS_CARD_HOLD_EXPIRED"
      ? "hold_expired"
      : error instanceof ConflictError && error.code === "POS_CARD_TOTAL_CHANGED"
        ? "total_changed"
        : isCardStockHoldConflict(error) || (error instanceof Error && /insufficient|no inventory record/i.test(error.message))
          ? "stock_unavailable" : "sale_failed";
    const recorded = await db.transaction(async (tx) => {
      const [updated] = await tx.update(posCardCheckouts)
        .set({ reviewReason })
        .where(and(checkoutScope(businessId, checkoutId), eq(posCardCheckouts.status, "review"),
          ...(reviewActorId === undefined ? [isNull(posCardCheckouts.reviewReason)] : [])))
        .returning({ id: posCardCheckouts.checkoutId });
      if (updated) await releaseCardStockInTx(tx, businessId, checkoutId);
      return updated;
    });
    if (recorded) {
      console.error("Unable to finalize verified card checkout", {
        transactionId,
        reason: error instanceof Error ? error.name : "Unknown error",
      });
    }
  }
  return getCardCheckout(businessId, checkout.locationId, checkoutId);
}

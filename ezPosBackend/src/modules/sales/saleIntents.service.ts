import { hasClearPaymentRisk } from "../../services/payments/provider.js";
import { and, eq, isNull, sql } from "drizzle-orm";
import { releaseEligibleInvoiceCommissionInTx } from "../commission/commission.service.js";
import { db } from "../../db/schema/index.js";
import { sales } from "../../db/schema/sales.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { salePaymentIntents } from "../../db/schema/salePaymentIntents.js";
import { customers } from "../../db/schema/customers.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { env } from "../../config/env.js";
import { recordAuditInTx } from "../../services/audit.js";
import {
  resolveIntentProvider,
  type SalePaymentProviderName,
} from "../../services/payments/saleProviders.js";
import type { VerificationResult } from "../../services/payments/provider.js";
import { postDueCollectionLedgerEntry } from "./sales.ledger.js";

/**
 * Electronic sale-payment intents: create → (customer pays on the
 * provider's surface) → server-side verify → sale_payments row + sale due
 * update, all in one transaction. Manual cashier payment rows are a
 * separate, unchanged flow — this layer adds VERIFIED electronic payments.
 */

export interface CreateIntentInput {
  provider: string;
  /** Method recorded on the captured payment row. */
  method: "bangla_qr" | "card";
  amount: number;
  /** Client-generated; also sent to the gateway as tran_id. */
  idempotencyKey: string;
  /** Where the customer's browser lands after the gateway. */
  redirectUrls: { success: string; fail: string; cancel: string };
}

export interface IntentResult {
  intentId: number;
  saleId: number;
  status: string;
  amount: number;
  provider: string;
  gatewayUrl: string | null;
  /** True when an existing intent was returned for the same key. */
  replayed: boolean;
}

function salePaymentStatus(paid: number, due: number) {
  if (due <= 0) return "paid" as const;
  if (paid > 0) return "partial" as const;
  return "unpaid" as const;
}

export async function createSalePaymentIntent(
  businessId: number,
  saleId: number,
  actorUserId: number | null,
  input: CreateIntentInput,
  allowedLocationIds?: number[] | null,
): Promise<IntentResult> {
  const amount = roundMoney(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new BadRequestError("The payment amount must be positive.");
  }

  // 1. Validate the sale and record the pending intent atomically. The
  // unique (business_id, idempotency_key) makes duplicate submissions
  // return the same intent instead of creating a second charge.
  const intentId = await db.transaction(async (tx) => {
    const [sale] = await tx
      .select({
        id: sales.id,
        dueAmount: sales.dueAmount,
        status:sales.status,
        paymentStatus: sales.paymentStatus,
        locationId: sales.locationId,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale) throw new NotFoundError("Sale not found.");
    assertLocationInScope(sale.locationId, allowedLocationIds);

    const findReplay = async () => {
      const [intent] = await tx.select({
        id: salePaymentIntents.id,
        saleId: salePaymentIntents.saleId,
        provider: salePaymentIntents.provider,
        method: salePaymentIntents.method,
        amount: salePaymentIntents.amount,
      }).from(salePaymentIntents).where(and(
        eq(salePaymentIntents.businessId, businessId),
        eq(salePaymentIntents.idempotencyKey, input.idempotencyKey),
      )).limit(1);
      if (!intent) return null;
      if (intent.saleId !== saleId || intent.provider !== input.provider ||
          intent.method !== input.method || Number(intent.amount) !== amount) {
        throw new ConflictError("This payment intent key was already used for a different payment.");
      }
      return { id: intent.id, replayed: true };
    };

    const replay = await findReplay();
    if (replay) return replay;
    const [active]=await tx.select({id:salePaymentIntents.id}).from(salePaymentIntents).where(and(
      eq(salePaymentIntents.businessId,businessId),eq(salePaymentIntents.saleId,saleId),
      eq(salePaymentIntents.status,"pending"))).limit(1);
    if (active) throw new ConflictError("Check the existing payment before starting another collection.");
    if (sale.status!=="completed") throw new ConflictError("Only completed invoices can collect payments.");
    if (sale.paymentStatus === "paid") {
      throw new ConflictError("This sale is already fully paid.");
    }
    const due = Number(sale.dueAmount);
    if (amount > due) {
      throw new BadRequestError(
        `The payment amount exceeds the outstanding due (${due.toFixed(2)}).`,
      );
    }

    const [created] = await tx
      .insert(salePaymentIntents)
      .values({
        businessId,
        saleId,
        provider: input.provider,
        method: input.method,
        amount,
        idempotencyKey: input.idempotencyKey,
        status: "pending",
      })
      .onConflictDoNothing({
        target: [salePaymentIntents.businessId, salePaymentIntents.idempotencyKey],
      })
      .returning({ id: salePaymentIntents.id });
    if (created) {
      await recordAuditInTx(tx, {
        businessId,
        actorUserId,
        locationId: sale.locationId,
        action: "sale.payment_intent.created",
        entityType: "sale_payment_intent",
        entityId: created.id,
        metadata: { saleId, amount, provider: input.provider, method: input.method },
      });
      return { id: created.id, replayed: false };
    }
    // Lost a create race with the same key — replay the winner.
    const winner = await findReplay();
    if (!winner) throw new ConflictError("Could not create the payment intent.");
    return winner;
  });

  // Only the transaction that inserted the reference can start a session.
  if (intentId.replayed) return currentIntent(intentId.id,businessId);
  const intent={id:intentId.id,saleId,provider:input.provider,status:"pending"};

  // 3. Initiate the gateway session OUTSIDE any transaction — network I/O
  // never holds row locks. The gateway tran_id is the idempotency key, so
  // IPN callbacks and provider retries always land on this row.
  const resolved = await resolveIntentProvider(businessId, intent.provider);
  if ("error" in resolved) {
    await db.update(salePaymentIntents).set({status:"failed",lastError:"Provider unavailable before initiation."})
      .where(and(eq(salePaymentIntents.id,intent.id),eq(salePaymentIntents.status,"pending"),isNull(salePaymentIntents.providerTxnId)));
    throw new BadRequestError(resolved.error);
  }
  const [saleCustomer] = await db
    .select({ name: customers.name, phone: customers.phone, email: customers.email })
    .from(sales)
    .leftJoin(customers, eq(customers.id, sales.customerId))
    .where(and(eq(sales.id, intent.saleId), eq(sales.businessId, businessId)))
    .limit(1);

  try {
    const session = await resolved.provider.initiateSession({
      tranId: input.idempotencyKey,
      amount,
      currency: "BDT",
      customer: {
        name: saleCustomer?.name ?? "Customer",
        email: saleCustomer?.email ?? "pos@ezpos.local",
        phone: saleCustomer?.phone ?? null,
      },
      description: `Invoice payment (sale #${intent.saleId})`,
      urls: input.redirectUrls,
      ipnUrl: `${env.backendUrl}/api/sales/payment-intents/ipn`,
    });
    const [started]=await db
      .update(salePaymentIntents)
      .set({
        gatewayUrl: session.gatewayUrl,
        providerSessionId: session.sessionId,
        lastError: null,
        updatedAt: new Date(),
      })
      .where(and(eq(salePaymentIntents.id, intent.id),eq(salePaymentIntents.status,"pending"),isNull(salePaymentIntents.providerTxnId)))
      .returning({id:salePaymentIntents.id});
    // A callback can commit while the session request is in flight.
    if (!started) return currentIntent(intent.id,businessId);
    return {
      intentId: intent.id,
      saleId: intent.saleId,
      status: intent.status,
      amount,
      provider: intent.provider,
      gatewayUrl: session.gatewayUrl,
      replayed: intentId.replayed,
    };
  } catch {
    await db.update(salePaymentIntents)
      .set({lastError:"Session result unknown. Check the original provider reference.",updatedAt:new Date()})
      .where(and(eq(salePaymentIntents.id,intent.id),eq(salePaymentIntents.status,"pending"),isNull(salePaymentIntents.providerTxnId)));
    return currentIntent(intent.id,businessId);
  }
}

async function currentIntent(id:number,businessId:number):Promise<IntentResult> {
  const [row]=await db.select().from(salePaymentIntents).where(and(
    eq(salePaymentIntents.id,id),eq(salePaymentIntents.businessId,businessId)));
  if (!row) throw new NotFoundError("Payment intent not found.");
  return {intentId:id,saleId:row.saleId,status:row.status==="pending" && row.providerTxnId ? "review" : row.status,amount:row.amount,provider:row.provider,
    gatewayUrl:row.status==="pending" && !row.providerTxnId ? row.gatewayUrl : null,replayed:true};
}

// Read the original reference under the authenticated sale scope. Provider
// calls run outside transactions, and only the normal verification path posts.
export async function recoverDuePayment(businessId:number,saleId:number,allowedLocationIds?:number[]|null) {
  const [sale]=await db.select({locationId:sales.locationId}).from(sales)
    .where(and(eq(sales.id,saleId),eq(sales.businessId,businessId)));
  if (!sale) throw new NotFoundError("Sale not found.");
  assertLocationInScope(sale.locationId,allowedLocationIds);
  const [intent]=await db.select().from(salePaymentIntents).where(and(
    eq(salePaymentIntents.businessId,businessId),eq(salePaymentIntents.saleId,saleId),
    eq(salePaymentIntents.status,"pending"))).orderBy(salePaymentIntents.id).limit(1);
  if (!intent) return null;
  if (intent.providerTxnId) return currentIntent(intent.id,businessId);
  const resolved=await resolveIntentProvider(businessId,intent.provider);
  if (!("error" in resolved) && resolved.provider.lookupPayment) {
    const result=await resolved.provider.lookupPayment(intent.idempotencyKey);
    if (result.validationId) {
      await verifySalePaymentIntent({businessId,intentId:intent.id,allowedLocationIds:allowedLocationIds??null},result.validationId);
    } else if (result.status) {
      await db.update(salePaymentIntents).set({status:result.status,gatewayUrl:null,updatedAt:new Date()})
        .where(and(eq(salePaymentIntents.id,intent.id),eq(salePaymentIntents.status,"pending"),isNull(salePaymentIntents.providerTxnId)));
    }
  }
  return currentIntent(intent.id,businessId);
}

export interface VerifyOutcome {
  verified: boolean;
  alreadyCaptured: boolean;
  intentId: number;
  saleId: number;
  salePaymentId?: number;
  salePaymentStatus?: string;
  reason?: string;
}

/**
 * THE capture core: verify the payment SERVER-SIDE with the provider, then
 * record the sale_payment row and update the sale's due in one transaction.
 * Idempotent — a captured intent short-circuits; concurrent verifications
 * serialize on the intent row lock. Called from the redirect-verify
 * endpoint (with business context) and the gateway IPN (without).
 */
export async function verifySalePaymentIntent(
  input: { businessId: number | null; intentId?: number; tranId?: string; allowedLocationIds?: number[] | null },
  valId: string,
): Promise<VerifyOutcome> {
  const lookup = db
    .select({
      id: salePaymentIntents.id,
      businessId: salePaymentIntents.businessId,
      saleId: salePaymentIntents.saleId,
      provider: salePaymentIntents.provider,
      amount: salePaymentIntents.amount,
      method: salePaymentIntents.method,
      status: salePaymentIntents.status,
      locationId: sales.locationId,
    })
    .from(salePaymentIntents)
    .innerJoin(sales, and(eq(sales.id, salePaymentIntents.saleId), eq(sales.businessId, salePaymentIntents.businessId)));

  const reference = input.intentId ? eq(salePaymentIntents.id, input.intentId)
    : input.tranId ? eq(salePaymentIntents.idempotencyKey, input.tranId) : null;
  if (!reference) throw new NotFoundError("Payment intent not found.");
  const [intent, duplicate] = await lookup.where(and(
    reference,
    input.businessId !== null ? eq(salePaymentIntents.businessId, input.businessId) : undefined,
  )).limit(2);
  if (!intent || duplicate) throw new NotFoundError("Payment intent not found.");
  assertLocationInScope(intent.locationId, input.allowedLocationIds);

  if (intent.status === "captured") {
    return {
      verified: true,
      alreadyCaptured: true,
      intentId: intent.id,
      saleId: intent.saleId,
    };
  }
  if (intent.status !== "pending") {
    return {
      verified: false,
      alreadyCaptured: false,
      intentId: intent.id,
      saleId: intent.saleId,
      reason: `This payment is ${intent.status}.`,
    };
  }

  const resolved = await resolveIntentProvider(
    intent.businessId,
    intent.provider,
  );
  if ("error" in resolved) {
    throw new BadRequestError(resolved.error);
  }
  let verification: VerificationResult;
  try {
    verification = await resolved.provider.verifyPayment({ valId });
  } catch (err) {
    await db
      .update(salePaymentIntents)
      .set({
        verifyAttempts: sql`${salePaymentIntents.verifyAttempts} + 1`,
        lastError: "Verification interrupted. Check the original payment.",
        updatedAt: new Date(),
      })
      .where(and(eq(salePaymentIntents.id, intent.id),eq(salePaymentIntents.status,"pending"),isNull(salePaymentIntents.providerTxnId)));
    throw err;
  }

  const outcome = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(salePaymentIntents)
      .where(eq(salePaymentIntents.id, intent.id))
      .for("update");
    if (!locked) throw new NotFoundError("Payment intent not found.");
    if (locked.status === "captured") {
      return {
        verified: true,
        alreadyCaptured: true,
        intentId: locked.id,
        saleId: locked.saleId,
      } satisfies VerifyOutcome;
    }
    if (locked.status !== "pending") {
      return {
        verified: false, alreadyCaptured: false, intentId: locked.id, saleId: locked.saleId,
        reason: `This payment is ${locked.status}.`,
      } satisfies VerifyOutcome;
    }

    if (locked.providerTxnId) return {verified:false,alreadyCaptured:false,intentId:locked.id,
      saleId:locked.saleId,reason:"Confirmed charge needs settlement review. Do not charge again."};
    if (locked.provider==="sslcommerz" && (!verification.valid || verification.raw.tran_id!==locked.idempotencyKey)) {
      // A missing validator response or unrelated validation ID cannot
      // establish that this invoice was unpaid.
      await tx.update(salePaymentIntents).set({lastError:"Awaiting provider confirmation.",
        verifyAttempts:sql`${salePaymentIntents.verifyAttempts}+1`,updatedAt:new Date()})
        .where(eq(salePaymentIntents.id,locked.id));
      return {verified:false,alreadyCaptured:false,intentId:locked.id,saleId:locked.saleId,
        reason:"Payment unconfirmed. Check the original reference."};
    }
    if (!verification.valid) {
      await tx
        .update(salePaymentIntents)
        .set({
          status: "failed",
          verifyAttempts: sql`${salePaymentIntents.verifyAttempts} + 1`,
          lastError: `Gateway status: ${verification.status}`,
          rawResponse: verification.raw,
          updatedAt: new Date(),
        })
        .where(eq(salePaymentIntents.id, locked.id));
      await recordAuditInTx(tx, {
        businessId: locked.businessId,
        actorUserId: null,
        action: "sale.payment_intent.failed",
        locationId: intent.locationId,
        entityType: "sale_payment_intent",
        entityId: locked.id,
        metadata: {
          saleId: locked.saleId,
          providerStatus: verification.status,
        },
      });
      return {
        verified: false,
        alreadyCaptured: false,
        intentId: locked.id,
        saleId: locked.saleId,
        reason: `The gateway could not validate this payment (${verification.status}).`,
      } satisfies VerifyOutcome;
    }

    const bankReference = verification.raw.bank_tran_id;
    const paymentReference = locked.provider === "sslcommerz" ? String(bankReference??"").trim() : verification.transactionId;
    const review = async (reason:string):Promise<VerifyOutcome> => {
      await tx.update(salePaymentIntents).set({
        lastError:"Settlement review required. "+reason,
        providerTxnId:paymentReference && paymentReference.length<=100 ? paymentReference : locked.idempotencyKey,
        rawResponse:verification.raw,gatewayUrl:null,updatedAt:new Date(),
        verifyAttempts:sql`${salePaymentIntents.verifyAttempts}+1`,
      }).where(eq(salePaymentIntents.id,locked.id));
      await recordAuditInTx(tx,{businessId:locked.businessId,actorUserId:null,locationId:intent.locationId,
        action:"sale.payment.capture_refused",entityType:"sale_payment_intent",entityId:locked.id,
        metadata:{saleId:locked.saleId,reason}});
      return {verified:false,alreadyCaptured:false,intentId:locked.id,saleId:locked.saleId,
        reason:"Confirmed charge needs settlement review. Do not charge again."};
    };
    if (verification.amount!==null && verification.amount !== Number(locked.amount))
      return review("amount_mismatch");
    if (locked.provider==="sslcommerz" && (verification.currency!=="BDT" ||
        verification.amount!==Number(locked.amount) || !hasClearPaymentRisk(verification.raw.risk_level) ||
        typeof bankReference!=="string" || bankReference.trim().length<6 || bankReference.length>100))
      return review("provider_details");

    // Lock the sale and reduce its due by the verified amount.
    const [sale] = await tx
      .select({
        id: sales.id,
        locationId: sales.locationId,
        dueAmount: sales.dueAmount,
        paymentStatus: sales.paymentStatus,
        finalTotal: sales.finalTotal,
        status: sales.status,
      })
      .from(sales)
      .where(
        and(
          eq(sales.id, locked.saleId),
          eq(sales.businessId, locked.businessId),
        ),
      )
      .for("update");
    if (!sale) throw new NotFoundError("Sale not found.");
    if (sale.status==="cancelled") return review("sale_cancelled");
    if (Number(locked.amount) > Number(sale.dueAmount)) return review("balance_changed");

    const newDue = roundMoney(
      Math.max(0, Number(sale.dueAmount) - Number(locked.amount)),
    );
    const paid = roundMoney(Number(sale.finalTotal) - newDue);
    const nextStatus = salePaymentStatus(paid, newDue);

    // Keep verified evidence if posting fails (for example, a closed
    // ledger period). Roll back all financial effects before flagging it.
    try {
      return await tx.transaction(async (tx) => {
        const [paymentRow] = await tx
          .insert(salePayments)
          .values({
            businessId: locked.businessId,
            saleId: locked.saleId,
            amount: roundMoney(Number(locked.amount)),
            paymentMethod: locked.method,
            reference: paymentReference,
          })
          .returning({ id: salePayments.id });
        if (!paymentRow) {
          throw new Error("Sale payment insert returned no row.");
        }

        await tx
          .update(sales)
          .set({ dueAmount: newDue, paymentStatus: nextStatus })
          .where(
            and(
              eq(sales.id, locked.saleId),
              eq(sales.businessId, locked.businessId),
            ),
          );

        await tx
          .update(salePaymentIntents)
          .set({
            status: "captured",
            providerTxnId: paymentReference,
            capturedSalePaymentId: paymentRow.id,
            rawResponse: verification.raw,
            lastError: null,
            updatedAt: new Date(),
          })
          .where(eq(salePaymentIntents.id, locked.id));
        await releaseEligibleInvoiceCommissionInTx(tx, locked.businessId, locked.saleId);

        if (locked.provider === "sslcommerz") {
          await postDueCollectionLedgerEntry(tx, {
            businessId: locked.businessId, paymentId: paymentRow.id,
            amount: Number(locked.amount), method: locked.method, sslcommerzClearing: true,
            locationId: sale.locationId, actorUserId: null,
          });
        }

        await recordAuditInTx(tx, {
          businessId: locked.businessId,
          actorUserId: null,
          action: "sale.payment.captured",
          locationId: sale.locationId,
          entityType: "sale_payment_intent",
          entityId: locked.id,
          metadata: {
            saleId: locked.saleId,
            salePaymentId: paymentRow.id,
            amount: Number(locked.amount),
            provider: locked.provider,
            method: locked.method,
            source: input.businessId === null ? "ipn" : "verify",
          },
        });

        return {
          verified: true,
          alreadyCaptured: false,
          intentId: locked.id,
          saleId: locked.saleId,
          salePaymentId: paymentRow.id,
          salePaymentStatus: nextStatus,
        } satisfies VerifyOutcome;
      });
    } catch {
      return review("posting_failed");
    }
  });

  return outcome;
}

export async function cancelSalePaymentIntent(
  businessId: number,
  intentId: number,
  actorUserId: number | null,
  allowedLocationIds?: number[] | null,
): Promise<{ cancelled: boolean }> {
  return db.transaction(async (tx) => {
    const [intent] = await tx
      .select({ id: salePaymentIntents.id, status: salePaymentIntents.status, provider:salePaymentIntents.provider, providerTxnId:salePaymentIntents.providerTxnId, locationId: sales.locationId })
      .from(salePaymentIntents)
      .innerJoin(sales, and(eq(sales.id, salePaymentIntents.saleId), eq(sales.businessId, salePaymentIntents.businessId)))
      .where(
        and(
          eq(salePaymentIntents.id, intentId),
          eq(salePaymentIntents.businessId, businessId),
        ),
      )
      .for("update", { of: salePaymentIntents });
    if (!intent) throw new NotFoundError("Payment intent not found.");
    assertLocationInScope(intent.locationId, allowedLocationIds);
    if (intent.status === "captured") {
      throw new ConflictError("A captured payment cannot be cancelled.");
    }
    if (intent.status==="pending" && (intent.providerTxnId || intent.provider==="sslcommerz")) {
      throw new ConflictError("Check provider status before cancelling this payment.");
    }
    if (intent.status !== "pending") {
      return { cancelled: false };
    }
    await tx
      .update(salePaymentIntents)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(eq(salePaymentIntents.id, intent.id));
    await recordAuditInTx(tx, {
      businessId,
      actorUserId,
      action: "sale.payment_intent.cancelled",
      locationId: intent.locationId,
      entityType: "sale_payment_intent",
      entityId: intent.id,
      metadata: {},
    });
    return { cancelled: true };
  });
}

/** Type re-export for the controller. */
export type { SalePaymentProviderName };

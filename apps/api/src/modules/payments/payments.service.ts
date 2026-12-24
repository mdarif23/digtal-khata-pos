import { matchesGatewayInvoice } from "../subscriptions/checkout-policy.js";
import { subscriptionEvents } from "../../db/schema/subscriptionEvents.js";
import { saasAdminAudit } from "../../db/schema/saasAdminAudit.js";
import { subscriptionPlans } from "../../db/schema/subscriptionPlans.js";
import { sql, and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { saasInvoices } from "../../db/schema/saasInvoices.js";
import { subscriptionPayments } from "../../db/schema/subscriptionPayments.js";
import { subscriptions } from "../../db/schema/subscriptions.js";
import { businesses } from "../../db/schema/businesses.js";
import { users } from "../../db/schema/users.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { getPaymentProvider } from "../../services/payments/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { addInterval, recordEvent } from "../subscriptions/subscription.service.js";
import {
  notifyPaymentSucceeded,
  notifySubscriptionActivated,
  notifySubscriptionRenewed,
} from "../../services/email/email.hooks.js";
import { env } from "../../config/env.js";

/**
 * Payment initiation and verification. THE rule: a subscription is never
 * activated because a browser landed on a success page — activation happens
 * only inside `verifyAndActivate`, after the provider's SERVER-SIDE
 * validation succeeds and the gateway-reported amount matches our stored
 * invoice amount. Both the IPN callback and the post-redirect verify
 * endpoint funnel into that one core, which is transactional and
 * idempotent (double IPNs, concurrent callbacks, and retry clicks are all
 * safe).
 *
 * One payment row per invoice (idempotency_key = `inv-<invoiceId>`): a
 * retry after failure resets the SAME row, so the gateway always sees one
 * stable tran_id per invoice.
 */

export interface InitiatedPayment {
  paymentId: number;
  idempotencyKey: string;
  amount: number;
  currency: string;
  gatewayUrl: string;
}

export async function initiatePayment(
  businessId: number,
  invoiceId: number,
  actor: { type: "customer" | "admin" | "system"; userId?: number | null },
): Promise<InitiatedPayment> {
  return db.transaction(async (tx) => {
    const [invoice] = await tx
      .select({
        id: saasInvoices.id,
        invoiceNumber: saasInvoices.invoiceNumber,
        status: saasInvoices.status,
        total: saasInvoices.total,
        currency: saasInvoices.currency,
        subscriptionId: saasInvoices.subscriptionId,
      })
      .from(saasInvoices)
      .where(
        and(
          eq(saasInvoices.id, invoiceId),
          eq(saasInvoices.businessId, businessId),
        ),
      )
      .for("update");
    if (!invoice) {
      throw new NotFoundError("Invoice not found.");
    }
    if (invoice.status === "paid") {
      throw new ConflictError("This invoice is already paid.");
    }
    if (invoice.status !== "pending") {
      throw new BadRequestError(
        "This invoice can no longer be paid (it was voided).",
      );
    }
    if (!invoice.subscriptionId) {
      throw new BadRequestError(
        "This invoice is not linked to a subscription.",
      );
    }

    const [customer] = await tx
      .select({
        name: users.fullName,
        email: users.email,
        phone: users.phone,
      })
      .from(businesses)
      .innerJoin(users, eq(users.id, businesses.createdByUserId))
      .where(eq(businesses.id, businessId));
    if (!customer) {
      throw new NotFoundError("Business not found.");
    }

    const provider = getPaymentProvider();
    if (provider.name === "sslcommerz" && env.sslcommerzSandbox && env.isProduction) {
      throw new BadRequestError("Sandbox subscription checkout is disabled in production.");
    }
    const idempotencyKey = `inv-${invoice.id}`;

    // One payment row per invoice: reuse it if a previous attempt failed,
    // otherwise block a duplicate (the unique idempotency_key enforces it).
    const [existing] = await tx
      .select({
        id: subscriptionPayments.id,
        status: subscriptionPayments.status,
      })
      .from(subscriptionPayments)
      .where(eq(subscriptionPayments.idempotencyKey, idempotencyKey))
      .for("update");

    if (existing && existing.status === "succeeded") {
      throw new ConflictError("This invoice is already paid.");
    }
    if (provider.name !== "mock" && existing &&
        !["failed", "canceled", "rejected"].includes(existing.status)) {
      throw new ConflictError("A payment is awaiting verification. Review billing or contact support.");
    }

    const gatewayInput = (paymentId: number) => ({
      tranId: idempotencyKey,
      amount: invoice.total,
      currency: invoice.currency,
      customer: {
        name: customer.name,
        email: customer.email,
        phone: customer.phone,
      },
      description: `ezPos subscription — invoice ${invoice.invoiceNumber}`,
      urls: {
        success: provider.name === "sslcommerz"
          ? `${env.backendUrl}/api/payments/return/success?paymentId=${paymentId}&businessId=${businessId}`
          : `${env.appUrl}/payment/success?paymentId=${paymentId}&businessId=${businessId}`,
        fail: `${env.backendUrl}/api/payments/return/failed?paymentId=${paymentId}&businessId=${businessId}`,
        cancel: `${env.backendUrl}/api/payments/return/canceled?paymentId=${paymentId}&businessId=${businessId}`,
      },
      ipnUrl: `${env.backendUrl}/api/payments/ipn`,
    });

    let paymentId: number;
    if (existing) {
      // Retry: reset the row; the session below is refreshed for it.
      paymentId = existing.id;
      await tx
        .update(subscriptionPayments)
        .set({
          status: "initiated",
          amount: invoice.total,
          currency: invoice.currency,
          failureReason: null,
          provider: provider.name,
        })
        .where(eq(subscriptionPayments.id, existing.id));
    } else {
      const [created] = await tx
        .insert(subscriptionPayments)
        .values({
          subscriptionId: invoice.subscriptionId,
          invoiceId: invoice.id,
          amount: invoice.total,
          currency: invoice.currency,
          status: "initiated",
          provider: provider.name,
          idempotencyKey,
        })
        .returning({ id: subscriptionPayments.id });
      if (!created) {
        throw new Error("Payment insert returned no row.");
      }
      paymentId = created.id;
    }

    // Gateway session (server-side, credentials never reach the browser).
    const session = await provider.initiateSession(gatewayInput(paymentId));
    if (provider.name === "sslcommerz") {
      const dest = new URL(session.gatewayUrl);
      const host = env.sslcommerzSandbox ? "sandbox.sslcommerz.com" : "securepay.sslcommerz.com";
      if (dest.origin !== "https://" + host || dest.username || dest.password)
        throw new ConflictError("Unexpected checkout destination. Contact support.");
    }
    await tx
      .update(subscriptionPayments)
      .set({ gatewaySessionId: session.sessionId })
      .where(eq(subscriptionPayments.id, paymentId));

    return {
      paymentId,
      idempotencyKey,
      amount: invoice.total,
      currency: invoice.currency,
      gatewayUrl: session.gatewayUrl,
    };
  });
}

export interface PaymentVerificationOutcome {
  subscriptionEffect?: "activated" | "renewed" | "unchanged";
  verified: boolean;
  alreadyVerified: boolean;
  paymentId: number;
  invoiceId: number | null;
  invoiceStatus: string | null;
  subscriptionStatus: string | null;
  reason?: string;
}

/**
 * THE activation core. Server-side verification → amount check → payment +
 * invoice + subscription update in one transaction. Idempotent: a payment
 * already succeeded short-circuits with alreadyVerified (double IPNs and
 * concurrent callbacks never double-activate or double-charge records).
 */
export async function verifyAndActivate(
  valId: string,
  options: {
    businessId?: number | null;
    paymentId?: number | null;
    tranId?: string | null;
    adminUserId?: number;
  } = {},
): Promise<PaymentVerificationOutcome> {
  // Only queue mail for a newly verified payment, and dispatch after commit.
  const afterCommit: Array<() => void> = [];
  const outcome = await db.transaction<PaymentVerificationOutcome>(async (tx) => {
    const paymentRow = tx
      .select({
        id: subscriptionPayments.id,
        idempotencyKey: subscriptionPayments.idempotencyKey,
        provider: subscriptionPayments.provider,
        subscriptionId: subscriptionPayments.subscriptionId,
        invoiceId: subscriptionPayments.invoiceId,
        amount: subscriptionPayments.amount,
        currency: subscriptionPayments.currency,
        status: subscriptionPayments.status,
        businessId: subscriptions.businessId,
      })
      .from(subscriptionPayments)
      .innerJoin(
        subscriptions,
        eq(subscriptions.id, subscriptionPayments.subscriptionId),
      );

    const [payment] = options.paymentId
      ? await paymentRow
          .where(eq(subscriptionPayments.id, options.paymentId))
          .for("update")
          .limit(1)
      : options.tranId
        ? await paymentRow
            .where(eq(subscriptionPayments.idempotencyKey, options.tranId))
            .for("update")
            .limit(1)
        : [];
    if (!payment) {
      throw new NotFoundError("Payment not found.");
    }
    if (
      options.businessId !== undefined &&
      options.businessId !== null &&
      payment.businessId !== options.businessId
    ) {
      // Foreign payment — same response as a missing one.
      throw new NotFoundError("Payment not found.");
    }

    if (payment.status === "succeeded") {
      return {
        verified: true,
        alreadyVerified: true,
        paymentId: payment.id,
        invoiceId: payment.invoiceId,
        invoiceStatus: "paid",
        subscriptionStatus: "active",
      };
    }

    const provider = getPaymentProvider();
    if (payment.provider !== provider.name ||
        (provider.name === "sslcommerz" && env.isProduction && env.sslcommerzSandbox))
      throw new ConflictError("Payment environment changed. Contact support.");
    const verification = await provider.verifyPayment({ valId });
    if (provider.name === "sslcommerz" &&
        (verification.status === "UNREACHABLE" || verification.raw.tran_id !== payment.idempotencyKey)) {
      throw new ConflictError("Payment could not be matched. Check again later.");
    }
    if (!verification.valid) {
      await tx
        .update(subscriptionPayments)
        .set({
          status: "verification_failed",
          failureReason: `Gateway status: ${verification.status}`,
          providerReference: verification.transactionId,
        })
        .where(eq(subscriptionPayments.id, payment.id));
      return {
        verified: false,
        alreadyVerified: false,
        paymentId: payment.id,
        invoiceId: payment.invoiceId,
        invoiceStatus: null,
        subscriptionStatus: null,
        reason: `The gateway could not validate this payment (${verification.status}).`,
      };
    }

    if (
      verification.amount !== null &&
      Math.abs(verification.amount - payment.amount) > 0.001
    ) {
      await tx
        .update(subscriptionPayments)
        .set({
          status: "verification_failed",
          failureReason: `Amount mismatch: gateway reported ${verification.amount}, expected ${payment.amount}`,
          providerReference: verification.transactionId,
        })
        .where(eq(subscriptionPayments.id, payment.id));
      return {
        verified: false,
        alreadyVerified: false,
        paymentId: payment.id,
        invoiceId: payment.invoiceId,
        invoiceStatus: null,
        subscriptionStatus: null,
        reason: "The gateway-reported amount does not match the invoice.",
      };
    }

    if (
      provider.name !== "mock" &&
      !matchesGatewayInvoice(verification, payment)
    )
      throw new ConflictError("The gateway did not confirm this invoice.");
    const [invoice] = await tx
      .select()
      .from(saasInvoices)
      .where(
        and(
          eq(saasInvoices.id, payment.invoiceId ?? -1),
          eq(saasInvoices.businessId, payment.businessId),
          eq(saasInvoices.subscriptionId, payment.subscriptionId),
        ),
      )
      .for("update");
    if (
      !invoice ||
      invoice.status !== "pending" ||
      invoice.total !== payment.amount ||
      invoice.currency !== payment.currency
    )
      throw new ConflictError("Invoice changed. Contact billing support.");
    const [renewal] = await tx
      .select()
      .from(subscriptionEvents)
      .where(
        and(
          eq(subscriptionEvents.subscriptionId, payment.subscriptionId),
          eq(subscriptionEvents.eventType, "renewal_requested"),
          sql`${subscriptionEvents.metadata}->>'invoiceId' = ${String(invoice.id)}`,
        ),
      )
      .limit(1);
    // Mark the payment succeeded.
    await tx
      .update(subscriptionPayments)
      .set({
        status: "succeeded",
        providerReference: verification.transactionId,
        paidAt: new Date(),
        failureReason: null,
      })
      .where(eq(subscriptionPayments.id, payment.id));

    // Mark the invoice paid.
    if (payment.invoiceId) {
      await tx
        .update(saasInvoices)
        .set({ status: "paid", paidAt: new Date() })
        .where(eq(saasInvoices.id, payment.invoiceId));
    }

    // Activate the subscription when it is in a payable state.
    const [subscription] = await tx
      .select({
        status: subscriptions.status,
        planId: subscriptions.planId,
        pendingPlanId: subscriptions.pendingPlanId,
      })
      .from(subscriptions)
      .where(eq(subscriptions.id, payment.subscriptionId))
      .for("update");
    let subscriptionEffect: NonNullable<
      PaymentVerificationOutcome["subscriptionEffect"]
    > = "unchanged";
    if (renewal) {
      const [plan] = await tx
        .select()
        .from(subscriptionPlans)
        .where(eq(subscriptionPlans.id, Number(renewal.metadata?.planId)));
      if (
        !subscription ||
        subscription.status === "suspended" ||
        !plan?.isActive ||
        plan.slug === env.trialPlanSlug ||
        (subscription.pendingPlanId ?? subscription.planId) !== plan.id ||
        plan.interval !== renewal.metadata?.interval ||
        plan.price !== invoice.total ||
        plan.currency !== invoice.currency ||
        !invoice.periodStart ||
        !invoice.periodEnd
      )
        throw new ConflictError(
          "Renewal terms changed. Contact billing support.",
        );
      subscriptionEffect = "renewed";
      // An initial invoice confers no service until its verified payment.
      const periodStart = renewal.metadata?.initial === true ? new Date() : invoice.periodStart;
      const periodEnd = renewal.metadata?.initial === true
        ? addInterval(periodStart, plan.interval) : invoice.periodEnd;
      if (renewal.metadata?.initial === true) {
        await tx.update(saasInvoices).set({ periodStart, periodEnd }).where(eq(saasInvoices.id, invoice.id));
      }
      afterCommit.push(() =>
        notifySubscriptionRenewed(payment.businessId, plan.name, periodEnd),
      );
      await tx
        .update(subscriptions)
        .set({
          status: "active",
          planId: plan.id,
          pendingPlanId: null,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          updatedAt: new Date(),
        })
        .where(eq(subscriptions.id, payment.subscriptionId));
    } else if (
      subscription &&
      // A suspended, expired, or canceled customer who completes a VERIFIED
      // payment is back in good standing — taking money without restoring
      // access is the failure mode this whitelist must never allow.
      ["trialing", "past_due", "suspended", "expired", "canceled"].includes(
        subscription.status,
      )
    ) {
      subscriptionEffect = "activated";
      const [activePlan] = await tx
        .select({ name: subscriptionPlans.name })
        .from(subscriptionPlans)
        .where(eq(subscriptionPlans.id, subscription.planId));
      if (activePlan)
        afterCommit.push(() =>
          notifySubscriptionActivated(payment.businessId, activePlan.name),
        );
      await tx
        .update(subscriptions)
        .set({ status: "active", updatedAt: new Date() })
        .where(eq(subscriptions.id, payment.subscriptionId));
    }

    await recordEvent(tx, {
      subscriptionId: payment.subscriptionId,
      eventType: "invoice_paid",
      fromStatus: subscription?.status ?? null,
      toStatus: "active",
      actor: { type: "system" },
      metadata: {
        paymentId: payment.id,
        invoiceId: payment.invoiceId,
        amount: payment.amount,
        provider: provider.name,
      },
    });

    if (options.adminUserId) {
      await tx.insert(saasAdminAudit).values({
        adminUserId: options.adminUserId, action: "payment.approved",
        entityType: "subscription_payment", entityId: payment.id,
        metadata: { invoiceId: invoice.id, businessId: payment.businessId,
          amount: payment.amount, currency: payment.currency, provider: payment.provider },
      });
    }
    await recordAuditInTx(tx, {
      businessId: payment.businessId,
      actorUserId: options.adminUserId ?? null,
      action: "subscription.payment.verified",
      entityType: "subscription_payment",
      entityId: payment.id,
      metadata: {
        invoiceId: payment.invoiceId,
        amount: Number(payment.amount),
        currency: payment.currency,
        provider: provider.name,
      },
    });

    afterCommit.push(() =>
      notifyPaymentSucceeded(
        payment.businessId,
        `${payment.currency} ${payment.amount.toLocaleString()}`,
        invoice.invoiceNumber,
      ),
    );

    return {
      verified: true,
      alreadyVerified: false,
      subscriptionEffect,
      paymentId: payment.id,
      invoiceId: payment.invoiceId,
      invoiceStatus: "paid",
      subscriptionStatus: "active",
    };
  });
  for (const notify of afterCommit) notify();
  return outcome;
}

/**
 * Marks a payment failed/canceled from a browser redirect. Never activates
 * anything; a failed payment is retried by initiating again (the row resets).
 */
export async function markPaymentAbandoned(
  businessId: number,
  paymentId: number,
  outcome: "failed" | "canceled",
): Promise<void> {
  return db.transaction(async (tx) => {
    const [payment] = await tx
      .select({
        id: subscriptionPayments.id,
        status: subscriptionPayments.status,
      })
      .from(subscriptionPayments)
      .innerJoin(
        subscriptions,
        eq(subscriptions.id, subscriptionPayments.subscriptionId),
      )
      .where(
        and(
          eq(subscriptionPayments.id, paymentId),
          eq(subscriptions.businessId, businessId),
        ),
      )
      .for("update");
    if (!payment || payment.status !== "initiated") return;
    await tx
      .update(subscriptionPayments)
      .set({
        status: outcome,
        failureReason:
          outcome === "failed"
            ? "Customer reported failure at the gateway."
            : "Customer canceled at the gateway.",
      })
      .where(eq(subscriptionPayments.id, paymentId));
  });
}

/** Never accept a browser or operator's claim as proof of settlement.
 * Resolve the stored merchant reference, then validate the provider result.
 * A negative decision also requires a terminal result from the gateway.
 */
export async function reconcilePayment(
  paymentId: number, action: "approve" | "reject" | "recheck",
  actor: { adminUserId: number } | { businessId: number },
) {
  const [row] = await db.select({
    businessId: subscriptions.businessId, invoiceId: subscriptionPayments.invoiceId,
    reference: subscriptionPayments.idempotencyKey, provider: subscriptionPayments.provider,
    status: subscriptionPayments.status, session: subscriptionPayments.gatewaySessionId,
  }).from(subscriptionPayments)
    .innerJoin(subscriptions, eq(subscriptions.id, subscriptionPayments.subscriptionId))
    .where(eq(subscriptionPayments.id, paymentId));
  if (!row || ("businessId" in actor && actor.businessId !== row.businessId))
    throw new NotFoundError("Payment not found.");
  if (row.status === "succeeded") throw new ConflictError("Payment already verified.");
  const provider = getPaymentProvider();
  if (!row.reference || !row.invoiceId || row.provider !== "sslcommerz" ||
      provider.name !== row.provider || !provider.lookupPayment ||
      (env.isProduction && env.sslcommerzSandbox))
    throw new ConflictError("Provider verification unavailable for this payment.");
  const result = await provider.lookupPayment(row.reference);
  if (result.validationId) {
    if (action === "reject") throw new ConflictError("Gateway reports a payment. Recheck before proceeding.");
    const verified = await verifyAndActivate(result.validationId, {
      paymentId, businessId: row.businessId, ...("adminUserId" in actor ? actor : {}),
    });
    if (!verified.verified) throw new ConflictError("Verification failed. Review payment details.");
    return "succeeded";
  }
  if (action === "approve" || !result.status)
    throw new ConflictError("No conclusive gateway evidence for this decision. Check again later.");
  const status = result.status === "cancelled" ? "canceled" : "failed";
  await db.transaction(async tx => {
    const [locked] = await tx.select().from(subscriptionPayments)
      .where(eq(subscriptionPayments.id, paymentId)).for("update");
    if (!locked || locked.gatewaySessionId !== row.session ||
        !["initiated", "verification_failed"].includes(locked.status))
      throw new ConflictError("Payment changed. Refresh the ledger.");
    await tx.update(subscriptionPayments).set({status, failureReason: "Gateway confirmed " + status})
      .where(eq(subscriptionPayments.id, paymentId));
    if ("adminUserId" in actor) await tx.insert(saasAdminAudit).values({
      adminUserId: actor.adminUserId, action: "payment.rejected",
      entityType: "subscription_payment", entityId: paymentId,
      metadata: { invoiceId: row.invoiceId, businessId: row.businessId, status, action },
    });
  });
  return status;
}

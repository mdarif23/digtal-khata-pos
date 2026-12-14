import type { Request, Response } from "express";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { paymentProviderConfigs } from "../../db/schema/paymentProviderConfigs.js";
import { env } from "../../config/env.js";
import { getBusinessId } from "../../middleware/business.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { encryptSecret } from "../../utils/encryption.js";
import { ConflictError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { verifyOrderPayment } from "../commerce/orderPayments.service.js";
import { originalOrderGateway, websiteAccount } from "../../services/payments/websiteGateway.js";
import { lockOnlineAccess } from "../businesses/channelAccess.js";

// Recheck one existing payment. No credential, amount or provider reference
// comes from the operator. A lookup alone never posts a receipt.
export async function recoverPayment(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const business = getBusinessId(req),
    site = Number(req.params.integrationId);
  const body = z
    .object({ orderId: z.number().int().positive().max(2147483647) })
    .strict()
    .safeParse(req.body);
  if (!Number.isSafeInteger(site) || site <= 0 || !body.success)
    return res.status(400).json({ success: false, message: "Enter the numeric order ID." });
  try {
    const sale = body.data.orderId;
    const {
      rows: [payment],
    } = await db.execute<{ provider: string; tran: string; status: string }>(sql`
      SELECT p.provider,p.idempotency_key tran,p.status FROM online_order_payments p
      JOIN sales s ON s.id=p.sale_id AND s.business_id=p.business_id
      JOIN integrations i ON s.integration_id=i.id AND s.business_id=i.business_id
      WHERE p.business_id=${business} AND i.id=${site} AND s.id=${sale}
      AND p.storefront_id IS NULL AND s.channel='custom_storefront' AND i.platform='custom_storefront' AND i.status='connected'`);
    if (!payment || !websiteAccount(payment.provider))
      return res
        .status(404)
        .json({ success: false, message: "No merchant payment for this site and order." });
    if (payment.status === "succeeded") return res.json({ success: true, data: { state: "recorded" } });
    const gateway = await originalOrderGateway(business, payment.provider);
    const match = await gateway.lookupPayment?.(payment.tran).catch(() => null);
    if (!match?.validationId)
      return res
        .status(409)
        .json({
          success: false,
          message: "No verified transaction yet. Check the merchant account before retrying.",
        });
    await db.transaction((tx) =>
      recordAuditInTx(tx, {
        businessId: business,
        actorUserId: req.user!.id,
        action: "integration.payment_recheck",
        entityType: "integration",
        entityId: site,
        metadata: { saleId: sale },
      }),
    );
    const receipt = await verifyOrderPayment({ tranId: payment.tran, valId: match.validationId });
    return res.json({ success: true, data: { state: receipt.paid ? "paid" : "review" } });
  } catch (err) {
    sendSafeError(res, err, "Cannot verify this order. Check the original merchant account.");
  }
}

export async function accountStatus(tx: Tx, business: number) {
  const {
    rows: [config],
  } = await tx.execute<{ mode: string; enabled: boolean }>(
    sql`SELECT mode,enabled FROM payment_provider_configs WHERE business_id=${business} AND provider='sslcommerz'`,
  );
  return {
    mode: config?.mode ?? (env.isProduction ? "live" : "sandbox"),
    state: !config
      ? "missing"
      : !config.enabled
        ? "disabled"
        : config.mode !== (env.isProduction ? "live" : "sandbox")
          ? "incompatible"
          : "configured",
    callbackReady: env.backendUrl.startsWith("https://"),
    simulated: !config && !env.isProduction && env.paymentProvider === "mock",
  };
}

// First setup only. Never change a POS merchant account, even if it is disabled.
export async function createMerchantAccount(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const business = getBusinessId(req);
  const site = Number(req.params.integrationId);
  const input = z
    .object({
      storeId: z.string().trim().min(1).max(128),
      storePassword: z
        .string()
        .min(1)
        .max(512)
        .refine((s) => !!s.trim()),
      mode: z.literal(env.isProduction ? "live" : "sandbox"),
      acknowledgeBusinessAccount: z.literal(true),
    })
    .strict()
    .safeParse(req.body);
  if (!Number.isSafeInteger(site) || site < 1 || !input.success)
    return res.status(400).json({
      success: false,
      message: "Check the merchant credentials and confirm the business account and mode.",
    });
  try {
    const data = await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, business, "storefrontApi");
      const website = await tx.execute(
        sql`SELECT id FROM integrations WHERE business_id=${business} AND id=${site} AND platform='custom_storefront' AND status='connected' FOR SHARE`,
      );
      if (!website.rowCount) throw new ConflictError("Choose a connected custom website.");
      if (env.isProduction && !env.backendUrl.startsWith("https://"))
        throw new ConflictError("Configure the HTTPS payment callback first.");
      const { storeId, storePassword, mode } = input.data;
      const [created] = await tx
        .insert(paymentProviderConfigs)
        .values({
          businessId: business,
          provider: "sslcommerz",
          mode,
          enabled: true,
          credentialsEncrypted: encryptSecret(JSON.stringify({ storeId, storePassword })),
        })
        .onConflictDoNothing()
        .returning({ id: paymentProviderConfigs.id });
      if (!created)
        throw new ConflictError(
          "This business already has an account. Refresh settings to check its status.",
        );
      await recordAuditInTx(tx, {
        businessId: business,
        actorUserId: req.user!.id,
        action: "integration.merchant_account_created",
        entityType: "integration",
        entityId: site,
        metadata: { provider: "sslcommerz", mode },
      });
      return accountStatus(tx, business);
    });
    return res.status(201).json({
      success: true,
      data,
      message: "Credentials saved. Verify checkout and settlement before opening payments.",
    });
  } catch (error) {
    sendSafeError(res, error, "Unable to save the merchant account.");
  }
}

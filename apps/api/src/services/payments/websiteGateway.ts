import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import { paymentProviderConfigs as configs } from "../../db/schema/paymentProviderConfigs.js";
import { decryptSecret } from "../../utils/encryption.js";
import { ConflictError } from "../../utils/handleError.js";
import { getPaymentProvider } from "./index.js";
import { sslcommerzProviderFor } from "./sslcommerzProvider.js";
import type { PaymentProvider } from "./provider.js";

export const websiteAccount = (name: string) => /^web_[a-f0-9]{24}$/.test(name);

// Bind the merchant identity and environment, not a password that rotates.
// Never substitute subscription credentials for a missing merchant account.
export async function websiteGateway(businessId: number, reader: Pick<typeof db, "select"> = db) {
  const [row] = await reader
    .select()
    .from(configs)
    .where(and(eq(configs.businessId, businessId), eq(configs.provider, "sslcommerz")))
    .limit(1);
  if (!row && !env.isProduction && env.paymentProvider === "mock") return getPaymentProvider();
  if (
    !row?.enabled ||
    row.mode !== (env.isProduction ? "live" : "sandbox") ||
    (env.isProduction && !env.backendUrl.startsWith("https://"))
  )
    throw new ConflictError(
      "Enable this business’s SSLCommerz merchant account and configure the payment callback before accepting online payments.",
    );
  const credentials = JSON.parse(decryptSecret(row.credentialsEncrypted)) as {
    storeId?: unknown;
    storePassword?: unknown;
  };
  if (
    typeof credentials.storeId !== "string" ||
    !credentials.storeId.trim() ||
    typeof credentials.storePassword !== "string" ||
    !credentials.storePassword.trim()
  )
    throw new ConflictError("Check the payment account settings for this business.");
  const storeId = credentials.storeId.trim();
  const name =
    "web_" +
    createHash("sha256")
      .update(JSON.stringify([businessId, row.mode, storeId]))
      .digest("hex")
      .slice(0, 24);
  return {
    ...sslcommerzProviderFor({
      storeId,
      storePassword: credentials.storePassword,
      sandbox: row.mode === "sandbox",
    }),
    name,
  } satisfies PaymentProvider;
}

export async function originalOrderGateway(businessId: number, reference: string) {
  const provider = websiteAccount(reference) ? await websiteGateway(businessId) : getPaymentProvider();
  if (provider.name !== reference)
    throw new ConflictError(
      "The original payment account is unavailable. Review the transaction before continuing.",
    );
  return provider;
}

import { originalOrderGateway, websiteAccount } from "../../services/payments/websiteGateway.js";
import { getPaymentProvider } from "../../services/payments/index.js";
import { resolveIntentProvider } from "../../services/payments/saleProviders.js";

// Hosted checkout uses platform credentials. POS intents keep the merchant configuration.
export async function resolveRefundProvider(businessId: number, name: string) {
  if (websiteAccount(name)) {
    try {
      return { provider: await originalOrderGateway(businessId, name) };
    } catch {
      return { error: "The original website merchant account is unavailable." };
    }
  }
  if (!name.startsWith("hosted_")) return resolveIntentProvider(businessId, name);
  const provider = getPaymentProvider();
  return name === "hosted_" + provider.name
    ? { provider }
    : { error: "The original hosted provider is unavailable." };
}

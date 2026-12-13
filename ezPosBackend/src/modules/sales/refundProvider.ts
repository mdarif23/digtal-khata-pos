import { getPaymentProvider } from "../../services/payments/index.js";
import { resolveIntentProvider } from "../../services/payments/saleProviders.js";

// Hosted checkout uses platform credentials. POS intents keep the merchant configuration.
export async function resolveRefundProvider(businessId: number, name: string) {
  if (!name.startsWith("hosted_")) return resolveIntentProvider(businessId, name);
  const provider = getPaymentProvider();
  return name === "hosted_" + provider.name
    ? { provider }
    : { error: "The original hosted provider is unavailable." };
}

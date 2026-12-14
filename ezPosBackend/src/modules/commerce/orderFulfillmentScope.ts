import { eq, inArray, or } from "drizzle-orm";
import { sales } from "../../db/schema/sales.js";

const onlineChannels = ["custom_storefront", "woocommerce"] as const;

export function isFulfillmentOrder(sale: Pick<typeof sales.$inferSelect, "channel" | "counterDelivery">) {
  return sale.counterDelivery || onlineChannels.some((channel) => channel === sale.channel);
}

export function fulfillmentOrderScope() {
  return or(eq(sales.counterDelivery, true), inArray(sales.channel, [...onlineChannels]))!;
}

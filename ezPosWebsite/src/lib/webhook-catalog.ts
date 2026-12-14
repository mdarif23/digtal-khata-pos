export const catalog = [
  ["order.created", "New order", "নতুন অর্ডার"],
  ["order.paid", "Order paid", "অর্ডারের টাকা জমা"],
  ["order.cancelled", "Order cancelled", "অর্ডার বাতিল"],
  ["order.shipped", "Order dispatched", "অর্ডার পাঠানো"],
  ["order.delivered", "Order delivered", "ডেলিভারি সম্পন্ন"],
  ["product.media.updated", "Product images changed", "পণ্যের ছবি পরিবর্তন"],
  ["order.confirmed", "Order confirmed", "অর্ডার নিশ্চিত"],
  ["order.updated", "Fulfillment status changed", "অর্ডারের অবস্থা পরিবর্তন"],
  ["order.completed", "Sale completed", "বিক্রি সম্পন্ন"],
  ["order.partially_delivered", "Partial delivery", "আংশিক ডেলিভারি"],
  ["inventory.updated", "Sellable stock changed", "বিক্রয়যোগ্য মজুত পরিবর্তন"],
  ["inventory.low", "Stock fell to alert level", "মজুত কমেছে"],
  ["inventory.out_of_stock", "Stock depleted", "মজুত শেষ"],
  ["inventory.restocked", "Stock available again", "আবার মজুত আছে"],
  ["inventory.reserved", "Stock reserved", "মজুত সংরক্ষণ"],
  ["inventory.released", "Hold released", "সংরক্ষণ বাতিল"],
  ["inventory.transferred", "Transfer received", "স্থানান্তর গ্রহণ"],
  ["product.created", "New product", "নতুন পণ্য"],
  ["product.updated", "Product details changed", "পণ্যের তথ্য পরিবর্তন"],
  ["product.archived", "Product deactivated", "পণ্য নিষ্ক্রিয়"],
  ["product.price.updated", "Base price changed", "মূল্য পরিবর্তন"],
  ["product.variant.updated", "Variant changed", "ভ্যারিয়েশন পরিবর্তন"],
  ["payment.initiated", "Payment session created", "পেমেন্ট শুরু"],
  ["payment.succeeded", "Payment posted", "পেমেন্ট জমা"],
  ["payment.review_required", "Capture needs review", "পেমেন্ট যাচাই প্রয়োজন"],
  ["payment.refunded", "Electronic refund confirmed", "পেমেন্ট ফেরত নিশ্চিত"],
  ["refund.created", "Refund recorded", "ফেরত নথিভুক্ত"],
  ["refund.completed", "Electronic payouts completed", "টাকা ফেরত সম্পন্ন"],
  ["refund.review_required", "Payout needs review", "ফেরত যাচাই প্রয়োজন"],
  ["return.requested", "Return requested", "ফেরতের অনুরোধ"],
  ["exchange.requested", "Exchange requested", "বিনিময়ের অনুরোধ"],
  ["exchange.completed", "Exchange completed", "বিনিময় সম্পন্ন"],
  ["exchange.rejected", "Exchange declined", "বিনিময় বাতিল"],
  ["fulfillment.created", "Package added", "প্যাকেজ তৈরি"],
  ["fulfillment.updated", "Package changed", "প্যাকেজ পরিবর্তন"],
  ["fulfillment.cancelled", "Package removed", "প্যাকেজ বাতিল"],
  ["shipment.created", "Shipment created", "চালান তৈরি"],
  ["shipment.dispatched", "Shipment dispatched", "চালান পাঠানো"],
  ["shipment.delivered", "Shipment delivered", "চালান পৌঁছেছে"],
  ["shipment.failed", "Delivery failed", "ডেলিভারি ব্যর্থ"],
  ["shipment.returned", "Shipment returned", "চালান ফেরত"],
  ["customer.created", "Customer registered", "নতুন ক্রেতা"],
  ["customer.updated", "Customer profile changed", "ক্রেতার তথ্য পরিবর্তন"],
  ["integration.connected", "Store connected", "স্টোর যুক্ত"],
  ["integration.disconnected", "Store disconnected", "স্টোর বিচ্ছিন্ন"],
  ["integration.sync_failed", "Store sync exhausted retries", "সিঙ্ক ব্যর্থ"],
  ["integration.sync_recovered", "Store sync recovered", "সিঙ্ক পুনরুদ্ধার"],
] as const;
export type EventKey = (typeof catalog)[number][0];
export const legacyEvents = catalog.slice(0, 6).map((r) => r[0]);
export function scopeFor(event: string) {
  if (
    /^(product\.|customer\.|integration\.|inventory\.(low|restocked|out_of_stock|transferred))/.test(
      event,
    )
  )
    return "business";
  return "store";
}
export function exampleData(event: string): Record<string, unknown> {
  const group = event.split(".")[0];
  if (group === "inventory")
    return event === "inventory.transferred"
      ? { transferId: 45, locationId: 1 }
      : { variantId: 11, locationId: 1, ...(event === "inventory.updated" ? { available: 4 } : {}) };
  if (group === "product")
    return { productId: 123, ...(event.includes("price") ? { variantId: 11, price: 49.5 } : {}) };
  if (group === "customer") return { customerId: 12 };
  if (group === "integration") return { integrationId: 5 };
  return {
    orderId: 1001,
    ...(event === "order.created"
      ? { invoiceNumber: "DEMO-01", total: 250, channel: "custom_storefront" }
      : {}),
    ...(group === "payment" || group === "refund" ? { amount: 250 } : {}),
  };
}

export function exampleEnvelope(event: string) {
  const siteId = scopeFor(event) === "store" ? 3 : null;
  const data = exampleData(event);
  return {
    id: "evt_demo_" + event,
    version: 1,
    event,
    test: true,
    environment: "test",
    siteId,
    source: { system: "ezpos", channel: data.channel ?? null, siteId },
    resourceVersion: 1,
    timestamp: "2026-12-01T00:00:00.000Z",
    data: { test: true, ...data },
  };
}

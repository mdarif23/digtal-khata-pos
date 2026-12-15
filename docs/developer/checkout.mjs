import { storefront } from "./ezpos-storefront.mjs";
const shop = storefront({
  origin: process.env.EZPOS_ORIGIN,
  secret: process.env.EZPOS_KEY,
  environment: "sandbox"
});
const cart = {
  customer: { name: "Demo buyer" }, paymentMethod: "cod",
  lines: [{ variantId: 1, quantity: 2 }]
};
const quote = await shop.quote(cart);
if (quote.total !== 500 || quote.currency !== "BDT")
  throw new Error("Review the quote before continuing");
// This demo accepts exactly BDT 500 in the sample store.
const order = await shop.place(cart, quote, "demo-order-01");
const status = await shop.order(order.orderId);
console.log(status.id, status.paymentStatus);

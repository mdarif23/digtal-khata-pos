import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { it, expect, vi } from "vitest";
import { CheckoutForm } from "../src/components/checkout-form";
vi.mock("../src/components/cart-context", () => ({
  useCart: () => ({
    items: [{ variantId: 1, name: "Book", price: 100, quantity: 1 }],
    ready: true,
    subtotal: 100,
  }),
}));
vi.mock("../src/components/shopper-context", () => ({ useShopper: () => ({ token: null }) }));
vi.mock("../src/components/analytics-beacon", () => ({ useTrackedCheckout: () => null }));
vi.mock("../src/components/use-cart-review", () => ({
  useCartReview: () => ({ message: null, canPickup: true }),
}));
function render(pickup: boolean, paymentMethods: { method: string; label: null }[]) {
  return renderToStaticMarkup(
    createElement(CheckoutForm, {
      storefrontId: 7,
      returnOrigin: "https://example.test",
      paymentMethods,
      storePickupEnabled: pickup,
      pickupLocation: null,
      zones: [],
      gatewayUnavailable: true,
    }),
  );
}
it("does not invent a cash option when all methods are disabled", () => {
  const html = render(false, []);
  expect(html).toContain("Delivery checkout is unavailable");
  expect(html).not.toContain("Cash on delivery");
  expect(html).toMatch(/disabled="">Place order/);
});
it("offers cash at collection for an explicitly eligible pickup-only store", () => {
  const html = render(true, []);
  expect(html).toContain("Pay cash when you collect");
  expect(html).not.toContain("Delivery checkout is unavailable");
});
it("explains a provider outage and displays the saved alternative", () => {
  const html = render(false, [{ method: "cod", label: null }]);
  expect(html).toContain("Online payment is temporarily unavailable");
  expect(html).toContain("Cash on delivery");
});

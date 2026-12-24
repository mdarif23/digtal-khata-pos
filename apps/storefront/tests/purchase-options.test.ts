import { it, expect, vi, afterEach } from "vitest";
import { coversAddress, preferredVariant } from "../src/lib/purchase-options";
import { POST } from "../src/app/api/checkout/route";

afterEach(() => vi.unstubAllGlobals());
it("prefers an available variant over a sold out default", () => {
  const first = { price: 100, sku: "D", id: 1, isDefault: true, availability: 0 };
  const second = { ...first, id: 2, isDefault: false, availability: 2 };
  expect(preferredVariant({ variants: [first, second] })).toBe(second);
  expect(preferredVariant({ variants: [first] })).toBe(first);
  expect(preferredVariant({ variants: [] })).toBeUndefined();
});
it("matches normalized city or area but rejects partial and blank matches", () => {
  expect(coversAddress(["New Town"], "Dhaka", " NEW  town ")).toBe(true);
  expect(coversAddress(["ঢাকা"], "ঢাকা", "")).toBe(true);
  expect(coversAddress(["Town", " "], "Dhaka", "New Town")).toBe(false);
  expect(coversAddress([" "], "", "")).toBe(false);
});
function send(extra: object) {
  return POST(
    new Request("http://shop.example.test/api/checkout", {
      method: "POST",
      headers: { "x-storefront-id": "9" },
      body: JSON.stringify({ storefrontId: 9, lines: [{ variantId: 5, quantity: 1 }], ...extra }),
    }),
  );
}
it("passes cart review through without reporting order creation", async () => {
  const data = { rows: [{ variantId: 5, reason: "Sold out" }] };
  const mock = vi.fn().mockResolvedValue(Response.json({ success: true, data }));
  vi.stubGlobal("fetch", mock);
  const res = await send({ reviewOnly: true });
  expect(res.status).toBe(200);
  expect((await res.json()).data).toEqual(data);
  expect(JSON.parse(mock.mock.calls[0][1].body).reviewOnly).toBe(true);
});
it("preserves the replacement quote and the provider outage signal", async () => {
  const mock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ success: false, quote: { total: 180 } }, { status: 409 }))
    .mockResolvedValueOnce(
      Response.json({ success: false, code: "GATEWAY_UNAVAILABLE" }, { status: 409 }),
    );
  vi.stubGlobal("fetch", mock);
  const res = await send({ reviewedTotal: 150 });
  expect(res.status).toBe(409);
  expect((await res.json()).quote.total).toBe(180);
  expect((await (await send({ paymentMethod: "sslcommerz" })).json()).code).toBe("GATEWAY_UNAVAILABLE");
});

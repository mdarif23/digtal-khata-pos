import { expect, it } from "vitest";
import { saleInputV1, saleRequestV1 } from "@ezpos/contracts";
import { createSalePayloadSchema } from "./cart.schema";

it("round-trips web checkout through the v1 wire and API parsers without changing the replay payload", () => {
  const payload = createSalePayloadSchema.parse({
    saleDate: new Date("2026-12-15T10:12:13.123+06:00"),
    idempotencyKey: "checkout-v1-replay",
    customerId: null, vatPercent: null, discount: null,
    items: [
      { variantId: 7, unitPrice: 120.5, quantity: 0.5, uomConversionId: 19, discount: null },
      { variantId: 7, unitPrice: 12, quantity: 2, uomConversionId: null, batchId: null, discount: null },
      { variantId: 12, unitPrice: 20, quantity: 1.005, discount: null },
    ],
    payments: [{ method: "cash", amount: 104.35, tendered: 110 }],
  });
  const wire = JSON.parse(JSON.stringify(payload));
  expect(wire.saleDate).toBe("2026-12-15T04:12:13.123Z");
  expect(saleRequestV1.parse(wire)).toStrictEqual(wire);
  expect(saleInputV1.parse(wire)).toStrictEqual(payload);
});

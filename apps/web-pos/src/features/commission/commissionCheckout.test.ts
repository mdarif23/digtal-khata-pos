import { describe, expect, it } from "vitest";
import { createSalePayloadSchema } from "@/features/pos/public/checkout-request";

describe("commission checkout payload", () => {
  it("preserves the invoice split and the item override through client validation", () => {
    const result = createSalePayloadSchema.parse({
      saleDate: new Date("2026-12-11T12:00:00.000Z"),
      customerId: null,
      payments: [{ method: "cash", amount: 100 }],
      discount: null,
      vatPercent: null,
      salespersonUserId: 1,
      commissionSplit: [{ userId: 1, shareBps: 7000 }, { userId: 2, shareBps: 3000 }],
      items: [{ variantId: 10, quantity: 1, unitPrice: 100, discount: null, salespersonUserId: 3 }],
    });
    expect(result.commissionSplit).toHaveLength(2);
    expect(result.items[0]?.salespersonUserId).toBe(3);
  });

  it("keeps attribution optional for the normal checkout", () => {
    const result = createSalePayloadSchema.safeParse({
      saleDate: new Date("2026-12-11T12:00:00.000Z"),
      customerId: null,
      payments: [{ method: "cash", amount: 100 }],
      discount: null,
      vatPercent: null,
      items: [{ variantId: 10, quantity: 1, unitPrice: 100, discount: null }],
    });
    expect(result.success).toBe(true);
  });
});

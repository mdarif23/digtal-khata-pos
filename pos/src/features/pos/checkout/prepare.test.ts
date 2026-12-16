import { describe, expect, it, vi } from "vitest";
import { type Preparation } from "@ezpos/pos-core";
import { webCheckout } from "./prepare.js";
import { createSalePayloadSchema } from "../schemas/cart.schema.js";

const input = {
  data: { saleDate: new Date("2026-12-15T09:30:00Z"), customerId: 7, vatPercent: null,
    payments: [{ method: "cash", amount: 100 }], discount: null },
  totals: { quoteCurrent: true, finalTotal: 100, deliveryFee: 20 },
  cart: [{ variants: [{ id: 3, sellingPrice: 100 }], quantity: 1 }],
  idempotencyKey: "checkout-parity", offline: false, reason: "", pricingApprovalToken: undefined,
  creditApprovalToken: undefined, discountApproval: undefined, useSelectedAttribution: false,
  salespersonUserId: null, itemSalespeople: {}, splitEnabled: false, secondarySalespersonId: null, primaryShare: "50",
};
const line = input.cart[0]!;
const cases: Record<string, Preparation> = {
  cash: input,
  split: { ...input, data: { ...input.data, payments: [{ method: "cash", amount: 50 }, { method: "due", amount: 50 }] } },
  offline: { ...input, offline: true },
  package: { ...input, cart: [{ ...line, uomConversionId: 2, conversionFactor: 12, unitPrice: 1200 }] },
  weight: { ...input, cart: [{ ...line, quantity: 1.125 }] },
  serial: { ...input, cart: [{ ...line, trackingType: "serial", serialNumbers: ["123"] }] },
  batch: { ...input, cart: [{ ...line, trackingType: "batch", batchId: 42, markdownId: 14 }] },
  attribution: { ...input, useSelectedAttribution: true, salespersonUserId: 3, secondarySalespersonId: 5,
    splitEnabled: true, primaryShare: "36.75", itemSalespeople: { "3:0": 5 } },
  delivery: { ...input, data: { ...input.data, delivery: { zoneId: 1, name: "Customer", phone: "01700000001", address: "12 A Road" } } },
  override: { ...input, reason: "Customer offer", pricingApprovalToken: "a".repeat(48),
    cart: [{ ...line, priceOverride: { unitPrice: 90, reason: "Offer" } }] },
};

describe("prepared checkout parity", () => {
  for (const [name, fixture] of Object.entries(cases)) {
    it(name, () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const original = createSalePayloadSchema.parse(webCheckout(fixture, "legacy"));
        for (const mode of ["compare", "shared"] as const) {
          expect(createSalePayloadSchema.parse(webCheckout(fixture, mode))).toEqual(original);
        }
        expect(warn).not.toHaveBeenCalled();
      } finally { warn.mockRestore(); }
    });
  }
});

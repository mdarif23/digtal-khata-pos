import test from "node:test";
import assert from "node:assert/strict";
import { saleRequestV1, saleInputV1, saleResponseV1, saleErrorV1 } from "@ezpos/contracts";

const payload = {
  saleDate: "2026-12-15T08:30:00.123Z",
  customerId: null,
  discount: null,
  vatPercent: null,
  payments: [{ method: "cash", amount: 60.25, tendered: 100 }],
  items: [{ variantId: 9, quantity: 0.5, unitPrice: 120.50, uomConversionId: 31, discount: null }],
  idempotencyKey: "checkout-v1-example",
};

test("v1 preserves wire fields and the API still parses legacy dates", () => {
  const wire = saleRequestV1.parse(payload);
  const parsed = saleInputV1.parse(wire);
  assert.ok(parsed.saleDate instanceof Date);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), payload);
  assert.equal(saleInputV1.parse({ ...payload, saleDate: "2026-12-15" }).saleDate.getUTCDate(), 15);
  assert.equal(saleRequestV1.safeParse({ ...payload, saleDate: "yesterday" }).success, false);
});

test("v1 keeps quantity precision and the API's discount and commission checks", () => {
  for (const quantity of [0, -1, 1.2345]) {
    const items = [{ ...payload.items[0], quantity }];
    assert.equal(saleInputV1.safeParse({ ...payload, items }).success, false);
  }
  assert.equal(saleInputV1.safeParse({ ...payload, discount: { type: "percentage", value: 101 } }).success, false);
  assert.equal(saleInputV1.safeParse({ ...payload, commissionSplit: [{ userId: 1, shareBps: 9999 }] }).success, false);
});

test("an error or incomplete acknowledgment cannot parse as a successful sale", () => {
  const error = { success: false, message: "Conflict", code: "CONFLICT" };
  assert.deepEqual(saleErrorV1.parse(error), error);
  assert.equal(saleResponseV1.safeParse(error).success, false);
  assert.equal(saleErrorV1.safeParse({ message: "Sale created", data: { sale: { id: 1 } } }).success, false);
  assert.equal(saleResponseV1.safeParse({ message: "Created", data: { sale: { id: 1 } } }).success, false);
});

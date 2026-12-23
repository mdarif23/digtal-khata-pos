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

test("mixed payments retain row order, amounts and references on the wire and at the API", () => {
  const payments = [
    { method: "cash", amount: 20, tendered: 20 },
    { method: "card", amount: 15, reference: "CARD-01" },
    { method: "bangla_qr", amount: 10.25, reference: "QR-02" },
    { method: "store_credit", amount: 5 },
    { method: "loyalty_points", amount: 3 },
    { method: "gift_card", amount: 2, reference: "GIFT-03" },
    { method: "due", amount: 5 },
  ];
  const request = { ...payload, customerId: 7, payments, reviewedTotal: 60.25 };
  const wire = saleRequestV1.parse(request);
  assert.deepEqual(wire, request);
  assert.deepEqual(saleInputV1.parse(wire).payments, payments);
  for (const invalid of [[], [{ method: "unknown" }], [{ method: "cash", amount: -1 }],
    [{ method: "cash", tendered: -1 }], [{ method: "card", reference: 42 }]]) {
    assert.equal(saleRequestV1.safeParse({ ...request, payments: invalid }).success, false);
  }
});

test("retry keys survive serialization and remain optional for legacy checkouts", () => {
  const { idempotencyKey, ...legacy } = payload;
  assert.deepEqual(saleRequestV1.parse(legacy), legacy);
  assert.equal("idempotencyKey" in saleInputV1.parse(legacy), false);
  for (const key of ["12345678", idempotencyKey, "counter-v1-example", "x".repeat(120)]) {
    const wire = saleRequestV1.parse({ ...payload, idempotencyKey: " " + key + " " });
    assert.equal(saleInputV1.parse(JSON.parse(JSON.stringify(wire))).idempotencyKey, key);
  }
  for (const key of ["        ", " 1234567 ", "x".repeat(121)]) {
    assert.equal(saleInputV1.safeParse({ ...payload, idempotencyKey: key }).success, false);
  }
});

test("charge amounts accept whole poisha without rounding unsupported fractions", () => {
  const withCharge = amount => ({ ...payload, charges: [{ label: "Delivery", amount }] });
  for (const amount of [0, 0.01, 0.29, 1.15, 10.99, 100]) {
    const request = withCharge(amount);
    const wire = saleRequestV1.parse(request);
    assert.deepEqual(wire.charges, request.charges);
    assert.deepEqual(saleInputV1.parse(wire).charges, request.charges);
  }
  for (const amount of [-0.01, 0.001, 0.291, 1.005, 1.159, "1.15", NaN, Infinity]) {
    const result = saleInputV1.safeParse(withCharge(amount));
    assert.equal(result.success, false);
    assert.deepEqual(result.error.issues[0].path, ["charges", 0, "amount"]);
  }
});

test("legacy acknowledgments and replays preserve sale and receipt identities", () => {
  const sale = {
    id: 42, invoiceNumber: "INV-42", subtotal: 60.25, discount: null, vat: null,
    finalTotal: 60.25, dueAmount: 0, paymentStatus: "paid",
  };
  const data = { sale, change: 39.75, paidAmount: 60.25, dueAmount: 0 };
  const legacy = { message: "Sale created successfully", data };
  assert.deepEqual(saleResponseV1.parse(legacy), legacy);
  const receipt = {
    saleId: sale.id, invoiceNumber: sale.invoiceNumber, finalTotal: sale.finalTotal,
    items: [{ variantId: 9, quantity: 0.5, lineTotal: 60.25 }],
  };
  const replay = { ...legacy, data: { ...data, replayed: true, receipt } };
  assert.deepEqual(saleResponseV1.parse(replay), replay);
  assert.equal(saleErrorV1.safeParse(replay).success, false);
  for (const invalid of [{ ...sale, id: 0 }, { ...sale, invoiceNumber: "" }]) {
    assert.equal(saleResponseV1.safeParse({ ...legacy, data: { ...data, sale: invalid } }).success, false);
  }
  const partial = { ...receipt, items: [{ quantity: 0.5 }] };
  assert.equal(saleResponseV1.safeParse({ ...legacy, data: { ...data, receipt: partial } }).success, false);
});

test("the API's flattened field errors survive parsing and cannot acknowledge a checkout", () => {
  const result = saleInputV1.safeParse({ ...payload, payments: [], items: [] });
  assert.equal(result.success, false);
  const error = { message: "Invalid sale data", errors: result.error.flatten() };
  assert.deepEqual(saleErrorV1.parse(error).errors, {
    formErrors: [], fieldErrors: { payments: ["Select a payment method"], items: ["Cart cannot be empty"] },
  });
  assert.equal(saleResponseV1.safeParse(error).success, false);
  const invalid = { formErrors: [], fieldErrors: { items: "Cart cannot be empty" } };
  assert.equal(saleErrorV1.safeParse({ ...error, errors: invalid }).success, false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { getCartTotals, wholePackages } from "@ezpos/pos-core";

test("the control cart prices one 12-pack and two singles at BDT 144", () => {
  const variants = [{ sellingPrice: 12 }];
  const cart = [{ quantity: 1, variants, unitPrice: 120 }, { quantity: 2, variants }];
  assert.equal(getCartTotals(cart, null, 0).finalTotal, 144);
  assert.equal(wholePackages(1, 12, 1), 12);
  assert.equal(wholePackages(14, 1, 12), 1);
  assert.equal(wholePackages(11, 1, 12), null);
});

test("item and cart discounts precede VAT, with charges added last", () => {
  const cart = [{ variants: [{ sellingPrice: "50.25" }], quantity: 2, discount: { type: "fixed", value: 0.5 } }];
  const totals = getCartTotals(cart, { type: "percentage", value: 10 }, 5, 1.25);
  assert.equal(totals.vat, 4.5);
  assert.equal(totals.finalTotal, 95.75);
});

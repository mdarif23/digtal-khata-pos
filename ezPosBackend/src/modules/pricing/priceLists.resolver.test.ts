import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assignmentRank, calculateListUnitPrice, quantitiesByVariant, selectListRule,
  type ListAssignment, type ListRule,
} from "./priceLists.resolver.js";

const any: ListAssignment = { customerId: null, groupId: null, locationId: null, channel: null };
const base: ListRule = {
  id: 1, variantId: null, productId: null, categoryId: null, brandId: null,
  minQuantity: 0, maxQuantity: null, method: "fixed", value: 150,
};
const rounding = { roundingIncrement: "0.01", roundingDirection: "nearest" } as const;

describe("price list resolution", () => {
  it("requires every qualifier and ranks customer, group, location, then channel", () => {
    const context: ListAssignment = { customerId: 1, groupId: 2, locationId: 3, channel: "pos" };
    assert.equal(assignmentRank({ ...any, customerId: 1, channel: "custom_storefront" }, context), -1);
    const ranks = [
      any, { ...any, channel: "pos" as const }, { ...any, locationId: 3 },
      { ...any, groupId: 2, locationId: 3, channel: "pos" as const }, { ...any, customerId: 1 },
    ].map((entry) => assignmentRank(entry, context));
    assert.deepEqual(ranks, [0, 1, 2, 7, 8]);
  });

  it("normalizes mixed entered units to one base quantity and resolves the highest eligible all-units tier", () => {
    const quantity = quantitiesByVariant([{ variantId: 7, quantity: 48 }, { variantId: 7, quantity: 2 }]).get(7)!;
    const target = { variantId: 7, productId: 8, brandId: 9, categoryIds: [2, 4], quantity };
    const rules = [
      base,
      { ...base, id: 2, variantId: 7, minQuantity: 10, maxQuantity: 49, value: 140 },
      { ...base, id: 3, variantId: 7, minQuantity: 50, value: 130 },
      { ...base, id: 4, productId: 8, minQuantity: 50, value: 120 },
    ];
    assert.equal(selectListRule(rules, target)?.value, 130);
    assert.equal(selectListRule(rules, { ...target, quantity: 49 })?.value, 140);
    assert.equal(selectListRule(rules, { ...target, quantity: 9 })?.value, 150);
    assert.equal(selectListRule([
      { ...base, categoryId: 4 }, { ...base, id: 5, categoryId: 2 }, { ...base, brandId: 9 },
    ], target)?.id, 5);
  });

  it("keeps fractional quantity thresholds stable and supports fixed, relative and landed-cost prices", () => {
    assert.equal(quantitiesByVariant([{ variantId: 7, quantity: 0.1 }, { variantId: 7, quantity: 0.2 }]).get(7), 0.3);
    assert.equal(calculateListUnitPrice(base, 100, null, rounding), 150);
    assert.equal(calculateListUnitPrice({ method: "amount", value: -15 }, 100, null, rounding), 85);
    assert.equal(calculateListUnitPrice({ method: "percentage", value: -20 }, 100, null, rounding), 80);
    assert.equal(calculateListUnitPrice({ method: "margin", value: 20 }, 100, 100_000_000n, rounding), 125);
    assert.equal(calculateListUnitPrice({ method: "markup", value: 20 }, 100, null, rounding), null);
    assert.equal(calculateListUnitPrice({ method: "amount", value: -101 }, 100, null, rounding), null);
  });
});

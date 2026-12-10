import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { priceScenarioSchema, simulatePriceChange, suggestMarginPrice } from "./pricing.scenario.js";
import { costChange } from "./pricing.supplierCosts.js";

const base = {
  currentPrice: 150, proposedPrice: 170, unitCost: 100, expectedQuantity: 200,
  demandChangePercent: 0, discountPercent: 0, vatPercent: 0,
  taxTreatment: "exclusive", fixedSellingCost: 0, sellingFeePercent: 0,
};

describe("price change simulator", () => {
  it("uses whole units and rounds the replacement volume up", () => {
    const outcome = simulatePriceChange(priceScenarioSchema.parse(base));
    assert.equal(outcome.current.grossProfit, 10_000);
    assert.equal(outcome.proposed.grossProfit, 14_000);
    assert.equal(outcome.requiredQuantity, 143);
  });

  it("applies discount, embedded VAT and selling expenses to fractional quantities", () => {
    const output = simulatePriceChange(priceScenarioSchema.parse({
      ...base, currentPrice: 125, proposedPrice: 150, unitCost: 75, expectedQuantity: 12.5,
      discountPercent: 10, vatPercent: 12.5, taxTreatment: "inclusive",
      demandChangePercent: -20, fixedSellingCost: 5, sellingFeePercent: 10, quantityIncrement: "fractional",
    }));
    assert.equal(output.current.netUnitRevenue, 100);
    assert.equal(output.current.contribution, 125);
    assert.equal(output.proposed.quantity, 10);
    assert.equal(output.proposed.contribution, 280);
    assert.equal(output.requiredQuantity, 4.465);
  });

  it("handles unprofitable and invalid scenarios", () => {
    const output = simulatePriceChange(priceScenarioSchema.parse({ ...base, proposedPrice: 99 }));
    assert.equal(output.requiredQuantity, null);
    assert.equal(output.proposed.contribution, -200);
    assert.equal(priceScenarioSchema.safeParse({ ...base, demandChangePercent: -101 }).success, false);
    assert.equal(priceScenarioSchema.safeParse({ ...base, sellingFeePercent: 100 }).success, false);
  });
});

describe("pricing recommendation math", () => {
  it("rounds target prices upward after inclusive VAT", () => {
    assert.equal(suggestMarginPrice(125, 30, 0, "0.01"), 178.58);
    assert.equal(suggestMarginPrice(120, 30, 20, "5"), 210);
    assert.equal(suggestMarginPrice(125, 100, 0, "0.01"), null);
  });

  it("retains the direction and handles a zero cost baseline", () => {
    assert.deepEqual(costChange(125, 95), { amount: -30, percent: -24 });
    assert.deepEqual(costChange(0, 5), { amount: 5, percent: null });
  });
});

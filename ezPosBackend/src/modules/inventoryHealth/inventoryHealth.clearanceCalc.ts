import { BadRequestError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { getCartTotals, getCartTotalsWithTaxRules, type TaxRuleSnapshot } from "../sales/utils/cartPricing.js";
import type { ClearanceInput } from "./inventoryHealth.actionValidation.js";
import { formatCost } from "./inventoryHealth.calculations.js";
import { calculateProfitabilityPreview } from "../pricing/pricing.engine.js";
import { moneyToMicros } from "../pricing/pricing.money.js";

export interface ClearanceLayer {
  id: number;
  quantity: number;
  costMicros: string | null;
}

export function clearanceAmounts(input: ClearanceInput, listPrice: number, floor: number | null,
  rules: TaxRuleSnapshot[], layers: ClearanceLayer[], committed: number) {
  const proposed = input.adjustment.type === "price" ? input.adjustment.value :
    input.adjustment.type === "fixed" ? listPrice - input.adjustment.value :
      listPrice * (1 - input.adjustment.value / 100);
  if (proposed < -1e-8 || proposed > listPrice + 1e-8) {
    throw new BadRequestError("The clearance price must be between zero and the current unit price.");
  }
  const unitPrice = roundMoney(Math.max(0, proposed));
  const items = [{ variantId: input.variantId, quantity: input.quantity, unitPrice, discount: null }];
  const taxes = rules.length ? getCartTotalsWithTaxRules(items, null, new Map([[input.variantId, rules]])) : null;
  const totals = taxes ?? getCartTotals(items, null, input.manualVatPercent ?? 0);
  const revenue = roundMoney(totals.afterDiscount - (taxes?.inclusiveTaxTotal ?? 0));

  const quantityScale = 1_000_000;
  let remaining = Math.round(input.quantity * quantityScale);
  let held = Math.round(committed * quantityScale);
  let cost = 0n;
  let priced = true;
  const selected: { batchId: number; quantity: number }[] = [];
  for (const layer of layers) {
    const total = Math.round(layer.quantity * quantityScale);
    const unavailable = Math.min(total, held);
    held -= unavailable;
    const used = Math.min(remaining, total - unavailable);
    if (used <= 0) continue;
    if (layer.costMicros === null) priced = false;
    else cost += BigInt(layer.costMicros) * BigInt(used);
    selected.push({ batchId: layer.id, quantity: used / quantityScale });
    remaining -= used;
    if (remaining === 0) break;
  }
  if (remaining > 0) throw new BadRequestError("The quantity exceeds the uncommitted units available in sellable stock layers.");
  // Sum unit cost × quantity before rounding, matching the sales cost basis.
  const costReleased = priced ? Number(formatCost((cost + 500_000n) / 1_000_000n)) : null;
  const grossProfit = costReleased === null ? null : roundMoney(revenue - costReleased);
  const netUnitBreakEven = costReleased === null ? null : Math.ceil(costReleased * 100 / input.quantity) / 100;
  const contribution = costReleased === null || !input.sellingCosts ? null : calculateProfitabilityPreview({
    price: revenue, costMicros: moneyToMicros(costReleased),
    assumptions: {
      fixedSellingCost: input.sellingCosts.fixedTotal,
      sellingFeePercent: input.sellingCosts.feePercent,
      targetContributionMarginPercent: 0,
    },
    minSellingPrice: null, minMarginPercent: null, roundingIncrement: "0.01",
  });
  return {
    listPrice, unitPrice, quantity: input.quantity, revenue, tax: totals.vat, cashProceeds: totals.finalTotal,
    costReleased, grossProfit, marginPercent: grossProfit !== null && revenue > 0 ? roundMoney(grossProfit / revenue * 100) : null,
    belowCost: grossProfit === null ? null : grossProfit < 0, belowMinimum: floor !== null && revenue < Math.ceil(floor * input.quantity * 100 - 1e-8) / 100,
    netUnitBreakEven, expectedRecovery: costReleased === null || costReleased === 0 ? null : roundMoney(revenue / costReleased * 100),
    contribution: contribution?.contributionProfit ?? null,
    contributionNetUnitBreakEven: contribution === null ? null
      : Math.ceil(contribution.contributionBreakEvenPrice * 100 / input.quantity) / 100,
    taxMethod: rules.length ? "configured_rules" : "manual_vat", selected,
  };
}

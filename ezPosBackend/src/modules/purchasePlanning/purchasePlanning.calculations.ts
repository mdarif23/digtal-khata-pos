import { calculatePurchaseFinancials, lineNetValue } from "../purchases/purchaseFinancials.service.js";
import { BadRequestError } from "../../utils/handleError.js";
import { cents, estimatedFreight } from "./purchasePlanning.sourcing.js";
import { roundMoney } from "../../utils/roundMoney.js";

export interface OrderChoice {
  variantId: number;
  supplierId: number;
  supplierName: string;
  quantity: number;
  unitPrice: number;
  minimumOrderValue: number | null;
  standardDeliveryFee?: number | null;
  freeDeliveryMinimum?: number | null;
  freight?: number;
  advancePaymentPercent?: number | null;
  targetOrderValue: number | null;
  estimatedArrival: string | null;
  daysToStockout: number | null;
  urgency: "critical" | "high" | "medium" | "healthy" | "unknown";
}

const priority = { critical: 0, high: 1, medium: 2, healthy: 3, unknown: 4 };
const lineTotal = (line: OrderChoice) => lineNetValue({ ...line, discount: 0, tax: 0 });

export function sortForPurchasing<T extends OrderChoice>(lines: T[]) {
  return [...lines].sort((a, b) => priority[a.urgency] - priority[b.urgency] ||
    (a.daysToStockout ?? Infinity) - (b.daysToStockout ?? Infinity) || a.variantId - b.variantId);
}

export function groupPurchaseLines<T extends OrderChoice>(lines: T[]) {
  const grouped = Map.groupBy(lines, (line) => line.supplierId);
  return [...grouped.entries()].sort(([a], [b]) => a - b).map(([supplierId, items]) => {
    const supplier = items[0]!;
    const freightOverrides = new Set(items.flatMap((item) => item.freight === undefined ? [] : [item.freight]));
    if (freightOverrides.size > 1) throw new BadRequestError("Enter one freight amount per supplier order.");
    const merchandise = roundMoney(items.reduce((sum, line) => sum + lineTotal(line), 0));
    const freight = freightOverrides.values().next().value ??
      estimatedFreight(merchandise, supplier.standardDeliveryFee ?? null, supplier.freeDeliveryMinimum ?? null);
    const total = calculatePurchaseFinancials({
      lines: items.map((item) => ({ ...item, discount: 0, tax: 0 })),
      orderDiscount: 0, orderTax: 0, supplierShipping: freight ?? 0,
    }).grandTotal;
    const estimatedArrival = items.every(({ estimatedArrival: date }) => date !== null)
      ? items.map(({ estimatedArrival: date }) => date!).sort().at(-1) ?? null : null;
    return {
      supplierId, supplierName: supplier.supplierName, items, total, estimatedArrival, merchandise, freight,
      estimatedAdvance: supplier.advancePaymentPercent == null || freight === null ? null : roundMoney(total * supplier.advancePaymentPercent / 100),
      minimumOrderValue: supplier.minimumOrderValue, targetOrderValue: supplier.targetOrderValue,
      meetsMinimum: supplier.minimumOrderValue === null || merchandise >= supplier.minimumOrderValue,
    };
  });
}

function budgetSelection<T extends OrderChoice>(ordered: T[], budget: number) {
  const picked = new Set<number>();
  const supplierSpend = new Map<number, bigint>();
  const selected: T[] = [];
  let remaining = cents(budget);
  for (const [index, line] of ordered.entries()) {
    if (picked.has(line.variantId)) continue;
    const groupSpend = supplierSpend.get(line.supplierId) ?? 0n;
    const minimum = cents(line.minimumOrderValue ?? 0);
    const bundle = [line];
    const bundleVariants = new Set([line.variantId]);
    let bundleCost = cents(lineTotal(line));
    for (const extra of ordered.slice(index + 1)) {
      if (groupSpend + bundleCost >= minimum) break;
      if (extra.supplierId !== line.supplierId || picked.has(extra.variantId) || bundleVariants.has(extra.variantId)) continue;
      const amount = cents(lineTotal(extra));
      if (bundleCost + amount > remaining) continue;
      bundleCost += amount;
      bundle.push(extra);
      bundleVariants.add(extra.variantId);
    }
    const freightAt = (amount: bigint) => cents(estimatedFreight(Number(amount) / 100,
      line.standardDeliveryFee ?? null, line.freeDeliveryMinimum ?? null) ?? 0);
    const priorFreight = supplierSpend.has(line.supplierId) ? freightAt(groupSpend) : 0n;
    const cost = bundleCost + freightAt(groupSpend + bundleCost) - priorFreight;
    if (cost > remaining || groupSpend + bundleCost < minimum) continue;
    for (const item of bundle) picked.add(item.variantId);
    selected.push(...bundle);
    supplierSpend.set(line.supplierId, groupSpend + bundleCost);
    remaining -= cost;
  }
  return selected;
}

export function buildScenarios<T extends OrderChoice>(lines: T[], budget: number | null, budgetAlternatives: T[] = lines) {
  const ordered = sortForPurchasing(lines);
  function summarize(name: "full" | "budget" | "critical" | "priority", selection: T[]) {
    const groups = groupPurchaseLines(selection).filter(({ meetsMinimum }) => meetsMinimum);
    const selectedIds = new Set(groups.flatMap(({ items }) => items.map(({ variantId }) => variantId)));
    const total = roundMoney(groups.reduce((sum, group) => sum + group.total, 0));
    const deferred = ordered.filter(({ variantId }) => !selectedIds.has(variantId));
    return {
      name, total, remainingBudget: budget === null ? null : roundMoney(budget - total),
      groups, selected: sortForPurchasing(groups.flatMap(({ items }) => items)),
      deferredVariantIds: deferred.map(({ variantId }) => variantId),
      unknownFreightSuppliers: groups.filter(({ freight }) => freight === null).length,
      deferredStockoutRisks: deferred.filter(({ daysToStockout }) => daysToStockout !== null).length,
    };
  }
  const critical = ordered.filter(({ urgency }) => urgency === "critical");
  const priorityLines = ordered.filter(({ urgency }) => urgency === "critical" || urgency === "high");
  return [
    summarize("full", ordered),
    ...(budget === null ? [] : [summarize("budget", budgetSelection(sortForPurchasing(budgetAlternatives), budget))]),
    summarize("critical", critical),
    summarize("priority", priorityLines),
  ];
}

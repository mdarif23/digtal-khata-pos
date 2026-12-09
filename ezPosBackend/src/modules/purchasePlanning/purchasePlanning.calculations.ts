import { calculatePurchaseFinancials, lineNetValue } from "../purchases/purchaseFinancials.service.js";
import { roundMoney } from "../../utils/roundMoney.js";

export interface OrderChoice {
  variantId: number;
  supplierId: number;
  supplierName: string;
  quantity: number;
  unitPrice: number;
  minimumOrderValue: number | null;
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
    const total = calculatePurchaseFinancials({
      lines: items.map((item) => ({ ...item, discount: 0, tax: 0 })),
      orderDiscount: 0, orderTax: 0, supplierShipping: 0,
    }).grandTotal;
    const estimatedArrival = items.every(({ estimatedArrival: date }) => date !== null)
      ? items.map(({ estimatedArrival: date }) => date!).sort().at(-1) ?? null : null;
    return {
      supplierId, supplierName: supplier.supplierName, items, total, estimatedArrival,
      minimumOrderValue: supplier.minimumOrderValue, targetOrderValue: supplier.targetOrderValue,
      meetsMinimum: supplier.minimumOrderValue === null || total >= supplier.minimumOrderValue,
    };
  });
}

function budgetSelection<T extends OrderChoice>(ordered: T[], budget: number) {
  const picked = new Set<number>();
  const supplierSpend = new Map<number, number>();
  let remaining = Math.round(budget * 100);
  const cents = (line: T) => Math.round(lineTotal(line) * 100);
  for (const [index, line] of ordered.entries()) {
    if (picked.has(line.variantId)) continue;
    const groupSpend = supplierSpend.get(line.supplierId) ?? 0;
    const minimum = Math.round((line.minimumOrderValue ?? 0) * 100);
    const bundle = [line];
    let bundleCost = cents(line);
    // Satisfy an order minimum as a group before committing any of its budget.
    for (const extra of ordered.slice(index + 1)) {
      if (groupSpend + bundleCost >= minimum) break;
      if (extra.supplierId !== line.supplierId || picked.has(extra.variantId)) continue;
      const amount = cents(extra);
      if (bundleCost + amount > remaining) continue;
      bundleCost += amount;
      bundle.push(extra);
    }
    if (bundleCost > remaining || groupSpend + bundleCost < minimum) continue;
    bundle.forEach(({ variantId }) => picked.add(variantId));
    supplierSpend.set(line.supplierId, groupSpend + bundleCost);
    remaining -= bundleCost;
  }
  return ordered.filter(({ variantId }) => picked.has(variantId));
}

export function buildScenarios<T extends OrderChoice>(lines: T[], budget: number | null) {
  const ordered = sortForPurchasing(lines);
  function summarize(name: "full" | "budget" | "critical" | "priority", selection: T[]) {
    const groups = groupPurchaseLines(selection).filter(({ meetsMinimum }) => meetsMinimum);
    const selectedIds = new Set(groups.flatMap(({ items }) => items.map(({ variantId }) => variantId)));
    const total = roundMoney(groups.reduce((sum, group) => sum + group.total, 0));
    const deferred = ordered.filter(({ variantId }) => !selectedIds.has(variantId));
    return {
      name, total, remainingBudget: budget === null ? null : roundMoney(budget - total),
      groups, selected: ordered.filter(({ variantId }) => selectedIds.has(variantId)),
      deferredVariantIds: deferred.map(({ variantId }) => variantId),
      deferredStockoutRisks: deferred.filter(({ daysToStockout }) => daysToStockout !== null).length,
    };
  }
  const critical = ordered.filter(({ urgency }) => urgency === "critical");
  const priorityLines = ordered.filter(({ urgency }) => urgency === "critical" || urgency === "high");
  return [
    summarize("full", ordered),
    ...(budget === null ? [] : [summarize("budget", budgetSelection(ordered, budget))]),
    summarize("critical", critical),
    summarize("priority", priorityLines),
  ];
}

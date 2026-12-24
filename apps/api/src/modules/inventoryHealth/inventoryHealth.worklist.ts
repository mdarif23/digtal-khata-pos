import { EXPORT_ROW_CAP, toCsv } from "../exports/exports.service.js";
import { BadRequestError, ForbiddenError } from "../../utils/handleError.js";
import { formatCost } from "./inventoryHealth.calculations.js";
import type { LoadedHealth } from "./inventoryHealth.service.js";
import type { StockFilters } from "./inventoryHealth.validation.js";

type HealthRow = LoadedHealth["rows"][number];

export function checkStockSort(filters: StockFilters, includeCost: boolean) {
  if (filters.sort === "cost" && !includeCost) throw new ForbiddenError("Cost sorting requires permission to view costs.");
}

function hasDataIssues({ metrics, fact }: Pick<HealthRow, "metrics" | "fact">) {
  return metrics.mismatched || fact.uncertainSales || metrics.unpricedQuantity > 1e-8;
}

function matchesStockFilters(row: HealthRow, { categoryId, brandId, classification, risk }: StockFilters) {
  const { fact, metrics } = row;
  return fact.matchesSearch &&
    (categoryId === undefined || fact.categoryId === categoryId) &&
    (brandId === undefined || fact.brandId === brandId) &&
    (classification === undefined || row.classification === classification) &&
    (risk !== "reserved" || metrics.reserved > 0) &&
    (risk !== "expired" || metrics.expired > 0) &&
    (risk !== "data_quality" || hasDataIssues(row));
}

function compareStockRows(a: HealthRow, b: HealthRow, filters: StockFilters) {
  let comparison: number;
  switch (filters.sort) {
    case "available":
      comparison = a.metrics.available - b.metrics.available;
      break;
    case "lastSale":
      if ((a.fact.lastSaleAt === null) !== (b.fact.lastSaleAt === null)) return a.fact.lastSaleAt === null ? 1 : -1;
      comparison = (a.fact.lastSaleAt?.getTime() ?? 0) - (b.fact.lastSaleAt?.getTime() ?? 0);
      break;
    case "cost":
      comparison = Number(a.metrics.knownCost > b.metrics.knownCost) - Number(a.metrics.knownCost < b.metrics.knownCost);
      break;
    default:
      comparison = a.fact.variantName.localeCompare(b.fact.variantName);
  }
  return comparison * (filters.direction === "asc" ? 1 : -1) ||
    a.fact.variantId - b.fact.variantId || a.fact.locationId - b.fact.locationId;
}

function stockRows({ rows }: LoadedHealth, filters: StockFilters, includeCost: boolean) {
  checkStockSort(filters, includeCost);
  return rows.filter((row) => matchesStockFilters(row, filters)).sort((a, b) => compareStockRows(a, b, filters));
}

function formatStockRow({ fact, metrics, classification, reason }: HealthRow, includeCost: boolean) {
  return {
    variantId: fact.variantId, productName: fact.productName, variantName: fact.variantName,
    sku: fact.sku, barcode: fact.barcode, categoryName: fact.categoryName, brandName: fact.brandName,
    locationId: fact.locationId, locationName: fact.locationName, unitLabel: fact.unitLabel,
    classification, reason, onHand: metrics.onHand, available: metrics.available,
    reserved: metrics.reserved, expired: metrics.expired, dataIssue: hasDataIssues({ fact, metrics }),
    netUnits: metrics.netSalesQuantity, lookbackDays: fact.lookbackDays,
    lastSoldAt: fact.lastSaleAt?.toISOString() ?? null, daysSinceLastSale: metrics.daysSinceLastSale,
    stockCost: includeCost ? formatCost(metrics.knownCost) : null,
    deadStockCapital: includeCost ? formatCost(classification === "dead_stock" ? metrics.availableCost : 0n) : null,
    demandIncomplete: fact.uncertainSales,
  };
}

export function stockPage(health: LoadedHealth, filters: StockFilters, includeCost: boolean, page: number, limit: number) {
  const rows = stockRows(health, filters, includeCost);
  const categories = new Map<number, string>();
  const brands = new Map<number, string>();
  for (const { fact } of health.rows) {
    if (fact.categoryId !== null && fact.categoryName) categories.set(fact.categoryId, fact.categoryName);
    if (fact.brandId !== null && fact.brandName) brands.set(fact.brandId, fact.brandName);
  }
  const options = (values: Map<number, string>) => Array.from(values, ([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
  return {
    ...health.scope, total: rows.length, page, limit, canViewCost: includeCost,
    categories: options(categories), brands: options(brands),
    rows: rows.slice((page - 1) * limit, page * limit).map((row) => formatStockRow(row, includeCost)),
  };
}

export function stockExport(health: LoadedHealth, filters: StockFilters, includeCost: boolean) {
  const rows = stockRows(health, filters, includeCost);
  if (rows.length > EXPORT_ROW_CAP) throw new BadRequestError("Too many rows to export. Narrow the stock filters and try again.");
  const header = [
    "as_of", "variant_id", "product", "variant", "sku", "barcode", "category", "brand",
    "location_id", "location", "status", "reason", "unit", "on_hand", "available",
    "reserved", "expired", "last_retained_sale", "days_since_last_sale", "net_units", "lookback_days", "data_issue",
    ...(includeCost ? ["currency", "known_stock_cost", "dead_stock_capital"] : []),
  ];
  const records = rows.map((item) => {
    const row = formatStockRow(item, includeCost);
    return [
      health.scope.asOf, row.variantId, row.productName, row.variantName, row.sku, row.barcode,
      row.categoryName, row.brandName, row.locationId, row.locationName,
      row.classification, row.reason, row.unitLabel, row.onHand, row.available, row.reserved, row.expired,
      row.lastSoldAt, row.daysSinceLastSale, row.demandIncomplete ? null : row.netUnits, row.lookbackDays, row.dataIssue,
      ...(includeCost ? [health.scope.currency, row.stockCost, row.deadStockCapital] : []),
    ];
  });
  return { file: toCsv("inventory-health", header, records), count: rows.length };
}

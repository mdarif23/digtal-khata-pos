import { hasPermission } from "../../middleware/permissions.js";
import { businessLocalDate, decimalToMinor, formatMinor } from "../../utils/money.js";
import { NotFoundError } from "../../utils/handleError.js";
import { listAccessibleLocationIds, listLocations } from "../locations/locations.service.js";
import { listActions } from "../inventoryHealth/inventoryHealth.actions.js";
import { stockBalance } from "../inventoryHealth/inventoryHealth.operations.js";
import { loadForecastSummary } from "../demandAnalytics/forecastSummary.service.js";
import { getSupplierPerformance } from "../procurement/supplierScorecard.service.js";
import { getDashboard } from "../customerIntelligence/customerAnalytics.js";
import { getPricingRecommendations } from "../pricing/pricing.recommendations.js";
import { generateCashForecast } from "../finance/finance.forecast.service.js";
import { getGrowthAnalytics } from "../finance/finance.overview.service.js";
import { getProfitCoverageStart } from "../finance/finance.reports.service.js";
import { alertsQuery, listPreventionAlerts } from "../lossPrevention/alerts.service.js";
import { describeRule, listRuleDefinitions, severities } from "../lossPrevention/rules.js";
import { getCommissionDashboard } from "../commission/commission.reporting.js";
import { available, businessTool, missing, money, type Measure, type ToolContext } from "./aiBusinessTools.js";

async function singleLocation({ context, locations }: ToolContext) {
  if (locations?.length !== 1) return undefined;
  return (await listLocations(context.businessId)).find((location) => location.id === locations[0] && location.status === "active")?.id;
}
const locationSet = async ({ locations, context }: ToolContext) => locations ? [...locations]
  : listAccessibleLocationIds(context.businessId, context.actorUserId, true);
const sumMoney = (values: string[]) => formatMinor(values.reduce((sum, value) => sum + decimalToMinor(value), 0n));
const knownNumber = (key: string, value: number | null | undefined) => value == null ? {} : { [key]: value };

export const advancedTools = [
  businessTool({ name: "get_inventory_clearance", metric: "inventoryClearance", report: "/api/inventory-health/recommendations",
    permissions: ["reports.inventory.view"] }, { mode: "snapshot", async load(ctx) {
    const ids = await locationSet(ctx);
    if (ids.length > 50) return missing("select_fewer_locations");
    const report = await listActions(ctx.context.businessId, ids, { type: "clearance", status: "active", page: 1, limit: 10 },
      { cost: false, purchase: false, return: false, manage: false });
    return { status: "available", values: { clearanceReviews: report.total }, rowCount: report.total,
      rows: report.rows.map(({ evidence }, index) => ({ id: index + 1,
        label: `${evidence.variantName} · ${evidence.locationName}`, values: { suggestedUnits: evidence.suggestedQuantity,
          onHandAvailable: evidence.available, ...knownNumber("daysSinceLastSale", evidence.daysSinceLastSale) },
        facts: { observation: evidence.reason, priority: evidence.priority } })) };
  } }),
  businessTool({ name: "get_inventory_forecast", metric: "stockForecast", report: "/api/inventory-intelligence/forecast-summary",
    permissions: ["reports.inventory.view"], subject: true }, { mode: "snapshot", async load(ctx) {
    const locationId = await singleLocation(ctx);
    if (!locationId) return missing("select_single_location");
    const canPurchase = hasPermission(ctx.context.permissions, "purchases.view");
    const [entry] = await loadForecastSummary(ctx.context.businessId, locationId, [ctx.referenceId!], 30, 7, canPurchase);
    if (!entry) throw new NotFoundError("Variant not found.");
    if (entry.plan) ctx.detailPermissions.add("purchases.view");
    const { forecast, plan } = entry;
    return { status: "available", values: { variantId: entry.variantId, horizonDays: forecast.horizon,
      ...knownNumber("expectedUnits", forecast.selected?.horizonUnits), ...knownNumber("dailyUnits", forecast.selected?.dailyUnits),
      ...knownNumber("suggestedPurchaseUnits", plan?.recommendation.quantity),
      ...knownNumber("scheduledIncomingUnits", plan?.scheduledIncomingUnits),
      ...knownNumber("daysUntilStockout", plan?.stockout?.daysRemaining) },
      facts: { confidence: forecast.confidence.level, ...(forecast.selected ? { method: forecast.selected.model.method } : {}),
        ...(plan ? { purchasingStatus: plan.recommendation.status } : {}),
        ...(plan?.recommendation.orderBy ? { orderBy: plan.recommendation.orderBy } : {}),
        ...(entry.forecastRefreshedAt ? { forecastRefreshedAt: entry.forecastRefreshedAt } : {}) } };
  } }),
  businessTool({ name: "get_supplier_performance", metric: "supplierPerformance", report: "/api/procurement/suppliers/:id/performance",
    permissions: ["purchases.view"], subject: true }, { mode: "dated", async load(ctx, range) {
    const locationId = await singleLocation(ctx);
    if (!locationId) return missing("select_single_location");
    const report = await getSupplierPerformance({ businessId: ctx.context.businessId, locationId,
      supplierId: ctx.referenceId! }, range);
    return { status: "available", values: { supplierId: ctx.referenceId!, scoreCoveragePercent: report.score.coverage,
      eligibleOrders: report.delivery.eligibleCompleted, attributableReceipts: report.quality.attributableReceipts,
      ...knownNumber("supplierScore", report.score.score), ...knownNumber("onTimePercent", report.delivery.onTimeRate),
      ...knownNumber("meanFillPercent", report.delivery.meanFillRate) }, facts: { confidence: report.score.confidence } };
  } }),
  businessTool({ name: "get_customer_intelligence", metric: "customerIntelligence", report: "/api/customer-intelligence/dashboard",
    permissions: ["customers.view", "reports.sales.view"], features: ["advancedReports"], restricted: true },
  { mode: "snapshot", async load(ctx) {
    if (ctx.locations?.length === 1 && !await singleLocation(ctx)) return missing("select_single_location");
    const report = await getDashboard({ businessId: ctx.context.businessId, locationIds: ctx.locations ? [...ctx.locations] : null,
      timezone: ctx.timezone, asOf: businessLocalDate(ctx.asOf, ctx.timezone), channel: undefined }, false, 30, 90, {});
    return available({ customers: report.selected.length, newCustomers: report.newCustomers,
      returningCustomers: report.returningCustomers, atRiskCustomers: report.segments["At risk"] ?? 0,
      ...knownNumber("repeatRatePercent", report.repeatRate === null ? null : report.repeatRate * 100),
      ...knownNumber("retentionRatePercent", report.retentionRate === null ? null : report.retentionRate * 100) });
  } }),
  businessTool({ name: "get_pricing_recommendations", metric: "pricingIntelligence", report: "/api/pricing/intelligence/recommendations",
    permissions: ["pricing.view", "products.view_cost"], restricted: true }, { mode: "snapshot", async load(ctx) {
    const locationId = await singleLocation(ctx);
    if (!locationId) return missing("select_single_location");
    const report = await getPricingRecommendations(ctx.context.businessId, locationId);
    return { status: "available", values: { pricingReviews: report.total, belowCostProducts: report.belowCost,
      missingCostProducts: report.missingCost, targetMarginPercent: report.targetMargin }, rowCount: report.total,
      rows: report.rows.slice(0, 10).map((row) => ({ id: row.variantId, label: row.name,
        values: { currentPrice: money(row.currentPrice), unitCost: money(row.cost),
          ...(row.suggestedPrice === null ? {} : { suggestedPrice: money(row.suggestedPrice) }),
          ...knownNumber("marginPercent", row.margin) }, facts: { priceReason: row.reason, costBasis: row.costBasis } })) };
  } }),
  businessTool({ name: "get_cash_forecast", metric: "cashForecast", report: "/api/finance/forecasts",
    permissions: ["finance.overview.view"], scope: "business", restricted: true }, { mode: "snapshot", async load(ctx) {
    const report = await generateCashForecast(ctx.context.businessId, "30");
    const last = report.daily.at(-1);
    if (!last || report.opening === null) return missing("insufficient_forecast");
    const low = report.daily.reduce((a, b) => decimalToMinor(a.closing) <= decimalToMinor(b.closing) ? a : b);
    return { status: "available", values: { openingCash: money(report.opening), projectedClosing: money(last.closing),
      lowestProjectedClosing: money(low.closing), forecastHistoryDays: report.confidence.historyDays,
      excludedObligations: report.excluded.reduce((total, row) => total + row.count, 0) },
      facts: { confidence: report.confidence.level, forecastStart: report.from, forecastEnd: report.to,
        lowCashDate: low.date, cutoffAt: report.cutoffAt } };
  } }),
  businessTool({ name: "get_loss_prevention_alerts", metric: "lossPrevention", report: "/api/loss-prevention/alerts",
    permissions: ["audit.view"], restricted: true }, { mode: "snapshot", async load(ctx) {
    const ruleKeys = listRuleDefinitions((permission) => hasPermission(ctx.context.permissions, permission)).map(({ id }) => id);
    // The page boundary reflects all visible rules, even those without rows on the first page.
    for (const key of ruleKeys) ctx.detailPermissions.add(describeRule(key).permission);
    const report = await listPreventionAlerts({ businessId: ctx.context.businessId, actorId: ctx.context.actorUserId,
      locationIds: ctx.locations ? [...ctx.locations] : null, ruleKeys }, alertsQuery.parse({}));
    return { status: "available", values: { alertsOnFirstPage: report.rows.length, alertRowsShown: Math.min(10, report.rows.length) },
      facts: { moreResults: report.hasNext ? "yes" : "no" }, rows: report.rows.slice(0, 10).map((row) => ({ id: row.id,
        label: row.name || describeRule(row.ruleKey).name, values: { occurrences: row.occurrenceCount },
        facts: { severity: severities[row.severity] ?? "unknown", alertStatus: row.status } })) };
  } }),
  businessTool({ name: "get_employee_commission", metric: "employeeCommission", report: "/api/commission/dashboard",
    permissions: ["commission.view"], restricted: true }, { mode: "dated", async load(ctx, range) {
    const report = await getCommissionDashboard(ctx.context.businessId, ctx.locations ? [...ctx.locations] : null, range.from, range.to, false);
    return available({ attributedRevenue: sumMoney(report.trends.map((row) => row.revenue)),
      commissionEarned: sumMoney(report.trends.map((row) => row.earned)), commissionExpense: sumMoney(report.trends.map((row) => row.expense)) });
  } }),
  businessTool({ name: "get_stock_balancing", metric: "stockBalancing", report: "/api/inventory-health/stock-balancing",
    permissions: ["reports.inventory.view", "inventory.transfer"] }, { mode: "snapshot", async load(ctx) {
    const ids = await locationSet(ctx);
    if (ids.length > 50) return missing("select_fewer_locations");
    if (ids.length < 2) return missing("select_multiple_locations");
    const report = await stockBalance(ctx.context.businessId, ids, undefined);
    return { status: "available", values: { transferSuggestions: report.proposals.length, stockMatrixRows: report.matrixTotal,
      targetDays: report.targetDays }, rowCount: report.proposals.length,
      rows: report.proposals.slice(0, 10).map((row, index) => ({ id: index + 1,
        label: `${row.variantName} · ${row.fromName} → ${row.toName}`, values: { suggestedTransferUnits: row.quantity,
          sourceAvailableUnits: row.sourceFree, destinationIncomingUnits: row.destinationIncoming } })) };
  } }),
  businessTool({ name: "get_business_growth", metric: "businessGrowth", report: "/api/finance/growth",
    permissions: ["finance.profit.view"], scope: "business", restricted: true }, { mode: "reportComparison", async load(ctx, range) {
    const [report, opening] = await Promise.all([getGrowthAnalytics(ctx.context.businessId, range), getProfitCoverageStart(ctx.context.businessId)]);
    const project = (period: typeof report.current): Measure => available({ merchandiseRevenue: money(period.recordedSales.netMerchandiseRevenue),
      merchandiseGrossProfit: money(period.recordedSales.grossProfit), salesCount: period.salesCount, newCustomers: period.newCustomers,
      ...(opening && period.from >= opening ? { netProfit: money(period.netProfit) } : {}) });
    return { current: project(report.current), comparison: project(report.previous),
      comparisonPeriod: { from: report.previous.from, to: report.previous.to } };
  } }),
];

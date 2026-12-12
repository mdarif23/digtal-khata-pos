import { z } from "zod";
import { hasPermission } from "../../middleware/permissions.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { dateRangeSchema } from "../reports/reports.validation.js";
import * as reports from "../reports/reports.service.js";
import { getProfitAndLoss, getProfitCoverageStart } from "../finance/finance.reports.service.js";
import { loadInventoryHealth, readHealthScope, summarizeHealth } from "../inventoryHealth/inventoryHealth.service.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { getLowStockSummary } from "../sales/dashboardMatrix.service.js";
import type { PlanFeatureKey } from "../../services/entitlements.js";
import type { AssistantContext } from "./aiAccess.js";
import { assistantMetrics, type AssistantMetric } from "./aiMetrics.js";
import { datedToolInput, resolveAssistantRanges, type DatedToolInput, type ReportRange } from "./aiPeriods.js";
import { defineAssistantTool } from "./aiTools.js";

const amount = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const measures = z.strictObject({
  status: z.literal("available"),
  values: z.record(z.string(), z.union([amount, z.number().finite()])),
  facts: z.record(z.string(), z.string().max(500)).optional(),
  rows: z.array(z.strictObject({ id: z.int().positive(), label: z.string().max(500),
    values: z.record(z.string(), z.union([amount, z.number().finite()])),
    facts: z.record(z.string(), z.string().max(500)).optional() })).max(20).optional(),
  rowCount: z.int().nonnegative().optional(),
});
const unavailable = z.strictObject({ status: z.literal("unavailable"),
  reason: z.enum(["ledger_coverage", "select_fewer_locations", "select_multiple_locations", "select_single_location", "mixed_currency", "insufficient_forecast"]) });
const measure = z.discriminatedUnion("status", [measures, unavailable]);
const rangeSchema = z.strictObject({ from: z.iso.date(), to: z.iso.date() });
const snapshotToolInput = z.strictObject({});
const referenceId = z.int().positive().max(2_147_483_647);
const datedSubjectInput = datedToolInput.extend({ referenceId });
const snapshotSubjectInput = snapshotToolInput.extend({ referenceId });
type ToolInput = typeof datedToolInput | typeof snapshotToolInput | typeof datedSubjectInput | typeof snapshotSubjectInput;

export const businessAnswerSchema = z.strictObject({
  metric: z.string(), version: z.int().positive(), report: z.string(), basis: z.string(),
  scope: z.union([z.strictObject({ kind: z.literal("business") }),
    z.strictObject({ kind: z.literal("locations"), ids: z.array(z.int().positive()).min(1).max(50) })]),
  currency: z.string().length(3), timezone: z.string(), asOf: z.iso.datetime(),
  period: rangeSchema.nullable(), comparisonPeriod: rangeSchema.nullable(),
  current: measure, comparison: measure.nullable(),
  detailPermissions: z.array(z.string().max(100)).max(50).optional(),
});

export type Measure = z.input<typeof measure>;
type Values = z.input<typeof measures>["values"];
export type ToolContext = { context: AssistantContext; asOf: Date; currency: string; timezone: string;
  locations: readonly number[] | undefined; referenceId: number | undefined; detailPermissions: Set<string> };
type ToolSpec = {
  name: string; metric: AssistantMetric; report: string; permissions: string[];
  features?: PlanFeatureKey[]; scope?: "business"; restricted?: boolean; subject?: boolean;
};

const counted = (value: unknown) => z.int().nonnegative().parse(value);
export const money = (value: unknown) => {
  const parsed = z.union([amount, z.number().finite()]).parse(value);
  return formatMinor(decimalToMinor(amount.parse(String(parsed))));
};
export const available = (values: Values): Measure => ({ status: "available", values });
export const missing = (reason: z.input<typeof unavailable>["reason"]): Measure => ({ status: "unavailable", reason });
const reportParams = (range: ReportRange) => dateRangeSchema.parse({ period: "custom", startDate: range.from, endDate: range.to });

export function businessTool(spec: ToolSpec, options: { mode: "dated"; load(ctx: ToolContext, range: ReportRange): Promise<Measure> }
  | { mode: "snapshot"; load(ctx: ToolContext): Promise<Measure> }
  | { mode: "reportComparison"; load(ctx: ToolContext, range: ReportRange): Promise<{
    current: Measure; comparison: Measure; comparisonPeriod: ReportRange;
  }> }) {
  const metric = assistantMetrics[spec.metric];
  return defineAssistantTool<ToolInput, typeof businessAnswerSchema>({
    name: spec.name, description: metric.source, permissions: spec.permissions, features: spec.features ?? [],
    scope: spec.scope ?? "any", classification: "read_only", dataClassification: spec.restricted ? "restricted" : "business",
    metrics: [spec.metric], maxBytes: 16_000, timeoutMs: 8_000,
    input: options.mode === "snapshot" ? (spec.subject ? snapshotSubjectInput : snapshotToolInput)
      : (spec.subject ? datedSubjectInput : datedToolInput), output: businessAnswerSchema,
    async run(context, input, signal): Promise<z.input<typeof businessAnswerSchema>> {
      const asOf = new Date();
      const ids = context.scope.kind === "locations" ? [...context.scope.ids] : undefined;
      const info = await readHealthScope(context.businessId, ids ?? [], asOf);
      const subject = "referenceId" in input ? referenceId.parse(input.referenceId) : undefined;
      const detailPermissions = new Set<string>();
      const toolContext: ToolContext = { context, asOf, currency: info.currency, timezone: info.timezone,
        locations: ids, referenceId: subject, detailPermissions };
      let period: ReportRange | null = null;
      let comparisonPeriod: ReportRange | null = null;
      let comparison: Measure | null = null;
      let current: Measure;
      signal.throwIfAborted();
      if (options.mode === "reportComparison") {
        period = resolveAssistantRanges({ ...(input as DatedToolInput), compare: false }, asOf, info.timezone).current;
        ({ current, comparison, comparisonPeriod } = await options.load(toolContext, period));
      } else if (options.mode === "dated") {
        const ranges = resolveAssistantRanges(input as DatedToolInput, asOf, info.timezone);
        period = ranges.current;
        comparisonPeriod = ranges.comparison;
        current = await options.load(toolContext, period);
        if (comparisonPeriod) {
          signal.throwIfAborted();
          comparison = await options.load(toolContext, comparisonPeriod);
        }
      } else {
        current = await options.load(toolContext);
      }
      return { metric: spec.metric, version: metric.version,
        report: subject === undefined ? spec.report : spec.report.replace(":id", String(subject)), basis: metric.source,
        scope: ids ? { kind: "locations", ids } : { kind: "business" }, currency: info.currency,
        timezone: info.timezone, asOf: asOf.toISOString(), period, comparisonPeriod, current, comparison,
        ...(detailPermissions.size ? { detailPermissions: [...detailPermissions] } : {}) };
    },
  });
}

export const businessTools = [
  businessTool({ name: "get_sales_summary", metric: "invoiceNetSales", report: "/api/reports/sales/summary",
    permissions: ["reports.sales.view"] }, { mode: "dated", async load({ context, locations }, range) {
    const { totals } = await reports.getSalesSummaryReport(context.businessId, reportParams(range), locations);
    return available({ netSales: money(totals.total_net_sales), invoiceSales: money(totals.total_gross_sales),
      refunds: money(totals.total_refunds), invoices: counted(totals.total_invoices) });
  } }),
  businessTool({ name: "get_profit_summary", metric: "postedNetProfit", report: "/api/finance/reports/pnl",
    permissions: ["finance.profit.view"], scope: "business", restricted: true }, { mode: "dated", async load({ context }, range) {
    const opening = await getProfitCoverageStart(context.businessId);
    if (!opening || range.from < opening) return missing("ledger_coverage");
    const report = await getProfitAndLoss(context.businessId, range.from, range.to);
    return available({ netProfit: money(report.netProfit), grossProfit: money(report.grossProfit),
      netRevenue: money(report.revenue.net), cogs: money(report.cogs), operatingExpenses: money(report.operatingExpenses.total),
      interest: money(report.interest) });
  } }),
  businessTool({ name: "get_expense_summary", metric: "incurredExpenses", report: "/api/reports/financial/expenses",
    permissions: ["reports.expense.view"] }, { mode: "dated", async load({ context, locations }, range) {
    const report = await reports.getExpenseTotals(context.businessId, range.from, range.to, locations);
    return available({ expenses: money(report.grandTotal), expenseCount: counted(report.totalCount) });
  } }),
  businessTool({ name: "get_inventory_summary", metric: "inventorySummary", report: "/api/inventory-health/summary",
    permissions: ["reports.inventory.view"] }, { mode: "snapshot", async load({ context, locations, asOf }) {
    const ids = [...(locations ?? await listAccessibleLocationIds(context.businessId, context.actorUserId, true))];
    if (ids.length > 50) return missing("select_fewer_locations");
    const summary = summarizeHealth(await loadInventoryHealth(context.businessId, ids, asOf),
      hasPermission(context.permissions, "products.view_cost"));
    return available({ variantLocations: summary.variantLocationCount,
      ...(summary.valuation ? { knownInventoryCost: money(summary.valuation.knownInventoryCost) } : {}),
      inconsistentRows: summary.dataQuality.inconsistentRows, unpricedRows: summary.dataQuality.unpricedRows });
  } }),
  businessTool({ name: "get_low_stock_products", metric: "lowStockOnHand", report: "/api/dashboard_summary",
    permissions: ["dashboard.view", "reports.inventory.view"] }, { mode: "snapshot", async load({ context, locations }) {
    const { rows } = await getLowStockSummary(context.businessId, locations);
    return { status: "available", values: {}, rows: rows.map((row) => ({ id: Number(row.id),
      label: String(row.variant_name), values: { onHand: Number(row.quantity) } })) };
  } }),
  businessTool({ name: "get_customer_receivables", metric: "customerReceivables", report: "/api/reports/financial/receivables",
    permissions: ["reports.financial.view"], restricted: true }, { mode: "snapshot", async load({ context, locations }) {
    const report = await reports.getCustomerReceivablesTotals(context.businessId, locations);
    return available({ receivable: money(report.totalReceivable), customers: counted(report.customerCount) });
  } }),
  businessTool({ name: "get_supplier_payables", metric: "supplierPayables", report: "/api/reports/purchases/payables",
    permissions: ["reports.purchase.view"], restricted: true }, { mode: "snapshot", async load({ context, locations }) {
    const { totals } = await reports.getSupplierPayablesReport(context.businessId, locations, false);
    if (counted(totals.excludedCurrencyOrders) > 0) return missing("mixed_currency");
    return available({ payable: money(totals.totalPayable), suppliers: counted(totals.supplierCount) });
  } }),
  businessTool({ name: "compare_locations", metric: "locationComparison", report: "/api/reports/locations/comparison",
    permissions: ["reports.financial.view"], features: ["advancedReports"], restricted: true },
  { mode: "dated", async load({ context, locations }, range) {
    const { rows, totals } = await reports.getLocationComparisonReport(context.businessId, reportParams(range), locations);
    if (rows.length < 2) return missing("select_multiple_locations");
    return { status: "available", values: { netSales: money(totals.net), expenses: money(totals.expenses), invoices: totals.invoiceCount },
      rowCount: rows.length, rows: rows.slice(0, 20).map((row) => ({ id: row.locationId, label: row.locationName,
        values: { netSales: money(row.net), expenses: money(row.expenses), invoices: row.invoiceCount } })) };
  } }),
];

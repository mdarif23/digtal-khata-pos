/** Release policy for shared metrics. Register a tool only after its domain
 * report and scope agree on the same versioned definition and parity tests. */
export const assistantMetrics = {
  invoiceNetSales: { version: 1, source: "Tax-inclusive invoice totals less refund headers by event date", status: "approved" },
  merchandiseProfit: { version: 1, source: "Recorded business sales, VAT-adjusted returns, and historical COGS", status: "parity_required" },
  postedNetProfit: { version: 1, source: "Posted Finance P&L from ledger activation", status: "approved" },
  incurredExpenses: { version: 1, source: "Non-deleted incurred expenses by business-local expense date", status: "approved" },
  inventorySummary: { version: 1, source: "Inventory Health counts and known landed-cost valuation", status: "approved" },
  lowStockOnHand: { version: 1, source: "Dashboard low-stock list based on on-hand quantities and variant alert thresholds", status: "approved" },
  customerReceivables: { version: 1, source: "Customer Receivables report, outstanding on completed unpaid or partial invoices", status: "approved" },
  supplierPayables: { version: 1, source: "Supplier Payables report, positive purchase balances in business currency after supplier ledger events", status: "approved" },
  locationComparison: { version: 1, source: "Location Comparison report, invoice net sales and incurred expenses by authorized branch", status: "approved" },
  inventoryClearance: { version: 1, source: "Active Inventory Health clearance recommendations for the selected locations", status: "approved" },
  stockForecast: { version: 1, source: "Inventory forecast summary, 30-day observation window and 7-day forecast horizon", status: "approved" },
  supplierPerformance: { version: 1, source: "Supplier scorecard for the selected location and reporting period", status: "approved" },
  customerIntelligence: { version: 1, source: "Customer Intelligence dashboard, 30-day activity and 90-day inactivity threshold", status: "approved" },
  pricingIntelligence: { version: 1, source: "Pricing recommendations using applicable landed cost, tax and configured margin target", status: "approved" },
  cashForecast: { version: 1, source: "Consolidated 30-day cash forecast from the posted ledger and eligible cash events", status: "approved" },
  lossPrevention: { version: 1, source: "Open loss-prevention alerts visible under the caller’s rule permissions", status: "approved" },
  employeeCommission: { version: 1, source: "Commission dashboard, attributed sales and recorded commission earnings and expense", status: "approved" },
  stockBalancing: { version: 1, source: "Inventory Health stock balance, observed demand and transferable surplus at authorized branches", status: "approved" },
  businessGrowth: { version: 1, source: "Growth Analytics, recorded merchandise sales and posted net profit, compared with the preceding equal-length period", status: "approved" },
} satisfies Record<string, { version: number; source: string; status: "parity_required" | "approved" }>;

export type AssistantMetric = keyof typeof assistantMetrics;

export function isMetricApproved(key: AssistantMetric) {
  const definition: { status: string } = assistantMetrics[key];
  return definition.status === "approved";
}

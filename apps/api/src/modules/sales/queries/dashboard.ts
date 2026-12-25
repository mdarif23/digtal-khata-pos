import { pool } from "../../../db/schema/index.js";
import type { ReportLocationScope } from "../../../utils/reportLocationScope.js";
import {
  type DashboardPeriod,
  getExpensesSummary,
  getInvoiceDues,
  getLowStockSummary,
  getNetProfit,
  getPaymentBreakdown,
  getProductsSummary,
  getProfitByCategory,
  getPurchasesSummary,
  getRecentSalesSummary,
  getReturnSummary,
  getSalesOverview,
  getSalesActivity,
  getSalesSummary,
  getStaleStockSummary,
  getTopCategories,
  getTopItemsByGross,
  getTopSellingProducts,
} from "../dashboardMatrix.service.js";

export async function readDashboardSummary(
  businessId: number,
  period: DashboardPeriod = "today",
  staleDays = 60,
  staleLimit = 10,
  locationId?: ReportLocationScope,
  signal?: AbortSignal,
) {
  return readDashboardSections({
    salesOverview: () => getSalesOverview(businessId, period, locationId),
    top_sold_products_by_category: () => getTopCategories(businessId, period, locationId),
    profitByCategory: () => getProfitByCategory(businessId, period, locationId),
    topItemsByGross: () => getTopItemsByGross(businessId, period, locationId),
    productsSummary: () => getProductsSummary(businessId, locationId),
    salesSummary: () => getSalesSummary(businessId, period, locationId),
    salesActivity: () => getSalesActivity(businessId, period, locationId),
    paymentBreakdown: () => getPaymentBreakdown(businessId, period, locationId),
    netProfit: () => getNetProfit(businessId, period, locationId),
    invoiceDue: () => getInvoiceDues(businessId, locationId),
    expensesSummary: () => getExpensesSummary(businessId, period, locationId),
    purchasesSummary: () => getPurchasesSummary(businessId, period, locationId),
    return_summary: () => getReturnSummary(businessId, period, locationId),
    recentSalesSummary: () => getRecentSalesSummary(businessId, period, locationId),
    lowStockSummary: () => getLowStockSummary(businessId, locationId),
    staleStockSummary: () => getStaleStockSummary(businessId, staleDays, staleLimit, locationId),
    topSellingProducts: () => getTopSellingProducts(businessId, period, locationId),
  }, signal);
}

/** Lazy queries keep one dashboard from exhausting the entire checkout
 * pool. Skip unstarted work after a disconnect or the first failed read.
 * The pool's own timeout still applies to statements already running. */
export async function readDashboardSections<Key extends string, Row>(
  sections: Record<Key, () => PromiseLike<{ rows: Row[] }>>,
  signal?: AbortSignal,
  maxConnections = pool.options.max,
): Promise<Record<Key, Row[]>> {
  const keys = Object.keys(sections) as Key[];
  const result = {} as Record<Key, Row[]>;
  const workers = Math.min(3, Math.max(1, Math.floor(maxConnections / 3)));
  let next = 0;
  let failed = false;
  async function readNext() {
    while (!failed && next < keys.length) {
      signal?.throwIfAborted();
      const key = keys[next++]!;
      try {
        result[key] = (await sections[key]()).rows;
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, readNext));
  return result;
}

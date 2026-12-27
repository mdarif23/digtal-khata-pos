import type { StoreFilter } from "../commerce/storefrontScope.js";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { allocatedRefundLinesSql, merchandiseRevenueSql, merchandiseRevenueWithChargesSql, netRefundSql } from "../../utils/salesReportingAmounts.js";
import { variantOptionsJoinSql } from "../../utils/variantDisplay.js";
import { expenses } from "../../db/schema/expenses.js";
import { expenseCategories } from "../../db/schema/expenseCategories.js";
import { and, desc, eq, gte, inArray, isNull, lte } from "drizzle-orm";

/**
 * Online Store Profitability (module three). All figures derive from
 * PERSISTED order-time snapshots — never current product prices:
 *
 *   Net Product Sales  = Σ(final_total − vat − delivery_fee)   [completed]
 *                      − Σ refund value after VAT reversal
 *   COGS               = Σ(cost_at_sale × qty) − restocked cost
 *   Gross Profit       = Net Product Sales − COGS
 *   Net Contribution   = Gross Profit
 *                      + shipping income (delivery_fee)
 *                      − outbound and return courier expenses
 *                      − packaging expense (sale_packages.packing_cost)
 *                      − gateway fees (except fees reclassified in a Steadfast remittance)
 *                      − marketplace commission (sales.marketplace_commission)
 *
 * Population: online channels only (woocommerce + custom_storefront — LAN
 * 'offline' replays are NOT online sales). Pending and cancelled orders are
 * NEVER counted as sales; shipping income stays separate from product
 * sales; VAT (collected tax) is excluded from revenue. Per-order cost
 * components are pre-aggregated with LATERAL joins (never multiplied across
 * package/payment rows). This is a CONTRIBUTION report — operating expenses
 * (rent, salaries…) only enter the separate channel-scoped operating view.
 */

export interface ProfitabilityFilters {
  storefrontId?: StoreFilter;
  /** ISO dates (YYYY-MM-DD), inclusive, on the sale date. */
  from?: string | undefined;
  to?: string | undefined;
  locationId?: number | undefined;
  accessibleLocationIds?: number[] | undefined;
  channel?: "woocommerce" | "custom_storefront" | undefined;
  courierName?: string | undefined;
  paymentMethod?: string | undefined;
}

export interface ProfitabilitySummary {
  totalOrders: number;
  completedOrders: number;
  cancelledOrders: number;
  refundCount: number;
  grossProductSales: number;
  discounts: number;
  productRefunds: number;
  netProductSales: number;
  cogs: number;
  restockedCost: number;
  grossProfit: number;
  shippingIncome: number;
  courierExpense: number;
  packagingExpense: number;
  gatewayFees: number;
  marketplaceCommission: number;
  netContributionProfit: number;
  grossMarginPercent: number | null;
  contributionMarginPercent: number | null;
}

export interface TrendPoint {
  date: string;
  netProductSales: number;
  cogs: number;
  grossProfit: number;
  shippingIncome: number;
  netContribution: number;
  orders: number;
}

export interface ProductProfitRow {
  variantId: number;
  productName: string;
  variantOptions: string | null;
  variantName: string | null;
  sku: string;
  categoryName: string | null;
  quantitySold: number;
  grossRevenue: number;
  refundedRevenue: number;
  netRevenue: number;
  cogs: number;
  restockedCost: number;
  grossProfit: number;
  marginPercent: number | null;
  returnQuantity: number;
}

export interface ChannelProfitRow {
  channel: string;
  orders: number;
  netProductSales: number;
  cogs: number;
  grossProfit: number;
  shippingIncome: number;
  courierExpense: number;
  packagingExpense: number;
  gatewayFees: number;
  marketplaceCommission: number;
  netContribution: number;
}

export interface ChannelExpenseRow {
  categoryId: number | null;
  categoryName: string | null;
  channel: string | null;
  amount: number;
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function eventWindow(column: ReturnType<typeof sql>, filters: ProfitabilityFilters, tz: string) {
  const conditions = [];
  if (filters.from) conditions.push(sql`${column} >= (${filters.from}::date::timestamp AT TIME ZONE ${tz})`);
  if (filters.to) conditions.push(sql`${column} < ((${filters.to}::date + 1)::timestamp AT TIME ZONE ${tz})`);
  return conditions.length ? sql.join(conditions, sql` and `) : sql`true`;
}

function scopeConditions(businessId: number, filters: ProfitabilityFilters, onlineOnly: boolean) {
  const scope = [sql`s.business_id = ${businessId}`];
  if (onlineOnly) scope.push(sql`s.channel in ('woocommerce', 'custom_storefront')`);
  if (filters.locationId !== undefined) scope.push(sql`s.location_id = ${filters.locationId}`);
  if (filters.accessibleLocationIds) scope.push(filters.accessibleLocationIds.length
    ? sql`s.location_id in (${sql.join(filters.accessibleLocationIds.map((id) => sql`${id}`), sql`, `)})`
    : sql`false`);
  if (filters.storefrontId !== undefined) {
    scope.push(sql`s.channel = 'custom_storefront'`, filters.storefrontId === "unattributed"
      ? sql`s.origin_storefront_id is null` : sql`s.origin_storefront_id = ${filters.storefrontId}`);
  }
  if (filters.channel) scope.push(sql`s.channel = ${filters.channel}`);
  if (filters.courierName) scope.push(sql`exists (
    select 1 from sale_shipments sh where sh.sale_id = s.id and sh.business_id = s.business_id and sh.courier_name = ${filters.courierName}
  )`);
  if (filters.paymentMethod) scope.push(sql`exists (
    select 1 from sale_payments sp where sp.sale_id = s.id and sp.business_id = s.business_id and sp.payment_method = ${filters.paymentMethod}
  )`);
  return sql.join(scope, sql` and `);
}

async function getRecordedProfitabilityRows(
  businessId: number, filters: ProfitabilityFilters, grouping: "total" | "day" | "channel", onlineOnly: boolean,
) {
  const tz = await getBusinessTimezone(db, businessId);
  const scope = scopeConditions(businessId, filters, onlineOnly);
  const saleDates = eventWindow(sql`s.created_at`, filters, tz);
  const refundDates = eventWindow(sql`r.created_at`, filters, tz);
  const group = grouping === "day" ? sql`day` : grouping === "channel" ? sql`channel` : null;
  return (await db.execute(sql`
    with refunds as materialized (
      select r.id, s.channel::text as channel, (r.created_at at time zone ${tz})::date as day,
             ${netRefundSql(sql`r.refund_total`, sql`s.vat`, sql`s.final_total`)} as product_refunds,
             case when r.status = 'restock' then coalesce((
               select sum(ri.quantity::numeric * si.cost_at_sale)
               from sale_refund_items ri
               join sale_items si on si.id = ri.sale_item_id and si.sale_id = s.id and si.business_id = s.business_id
               where ri.refund_id = r.id and ri.business_id = s.business_id
             ), 0) else 0 end as restocked_cost
      from sale_refunds r join sales s on s.id = r.sale_id and s.business_id = r.business_id
      where ${scope} and ${refundDates} and s.status in ('completed', 'refunded')
    ), orders as materialized (
      select s.id, s.channel::text as channel, (s.created_at at time zone ${tz})::date as day,
        s.status, s.final_total, s.vat, s.discount, s.delivery_fee, s.marketplace_commission
      from sales s where ${scope} and ${saleDates}
    ), order_amounts as materialized (
      select a.sale_id, sum(charges) as charges, sum(coupons) as coupons, sum(cogs) as cogs,
        sum(courier) as courier, sum(packaging) as packaging, sum(gateway) as gateway
      from (
        select a.sale_id, sum(a.amount) as charges, 0 as coupons, 0 as cogs, 0 as courier, 0 as packaging, 0 as gateway
        from sale_charges a where a.business_id = ${businessId} and a.sale_id in (select id from orders) group by a.sale_id
        union all
        select a.sale_id, 0, sum(a.discount_amount), 0, 0, 0, 0
        from coupon_redemptions a where a.business_id = ${businessId} and a.sale_id in (select id from orders) group by a.sale_id
        union all
        select a.sale_id, 0, 0, sum(a.cost_at_sale * a.quantity::numeric), 0, 0, 0
        from sale_items a where a.business_id = ${businessId} and a.sale_id in (select id from orders) group by a.sale_id
        union all
        select a.sale_id, 0, 0, 0, sum(coalesce(a.shipping_cost, 0) + coalesce(a.return_shipping_cost, 0)), 0, 0
        from sale_shipments a where a.business_id = ${businessId} and a.sale_id in (select id from orders) group by a.sale_id
        union all
        select a.sale_id, 0, 0, 0, 0, sum(a.packing_cost), 0
        from sale_packages a where a.business_id = ${businessId} and a.sale_id in (select id from orders) group by a.sale_id
        union all
        select a.sale_id, 0, 0, 0, 0, 0, sum(a.gateway_fee)
        from sale_payments a
        where a.business_id = ${businessId} and a.sale_id in (select id from orders) and a.steadfast_reconciled_line_id is null group by a.sale_id
      ) a group by a.sale_id
    ), sold as (
      select s.channel, s.day, s.status,
        ${merchandiseRevenueWithChargesSql(sql`a.charges`)} as merchandise,
        coalesce(s.discount, 0) + coalesce(a.coupons, 0) as discounts,
        coalesce(a.cogs, 0) as cogs, coalesce(s.delivery_fee, 0) as shipping_income,
        coalesce(a.courier, 0) as courier_expense, coalesce(a.packaging, 0) as packaging_expense,
        coalesce(a.gateway, 0) as gateway_fees, coalesce(s.marketplace_commission, 0) as commission
      from orders s left join order_amounts a on a.sale_id = s.id
    ), events as (
      select channel, day, 1 as total_orders, (status in ('completed', 'refunded'))::int as completed_orders,
        (status = 'cancelled')::int as cancelled_orders, 0 as refund_count,
        case when status in ('completed', 'refunded') then merchandise else 0 end as net_product_sales,
        case when status in ('completed', 'refunded') then merchandise + discounts else 0 end as gross_product_sales,
        case when status in ('completed', 'refunded') then discounts else 0 end as discounts,
        0 as product_refunds,
        case when status in ('completed', 'refunded') then cogs else 0 end as cogs,
        0 as restocked_cost,
        case when status in ('completed', 'refunded') then shipping_income else 0 end as shipping_income,
        courier_expense, packaging_expense, gateway_fees,
        case when status in ('completed', 'refunded') then commission else 0 end as commission
      from sold
      union all
      select channel, day, 0, 0, 0, 1, -product_refunds, 0, 0, product_refunds,
        -restocked_cost, restocked_cost, 0, 0, 0, 0, 0
      from refunds
    )
    select ${group ? sql`${group}::text as key,` : sql``}
      sum(total_orders) as total_orders, sum(completed_orders) as completed_orders, sum(cancelled_orders) as cancelled_orders,
      sum(refund_count) as refund_count, sum(net_product_sales) as net_product_sales, sum(gross_product_sales) as gross_product_sales,
      sum(discounts) as discounts, sum(product_refunds) as product_refunds, sum(cogs) as cogs, sum(restocked_cost) as restocked_cost,
      sum(shipping_income) as shipping_income, sum(courier_expense) as courier_expense, sum(packaging_expense) as packaging_expense,
      sum(gateway_fees) as gateway_fees, sum(commission) as commission
    from events ${group ? sql`group by ${group} order by ${group}` : sql``}
  `)).rows;
}

function recordedSummary(row: Record<string, unknown>): ProfitabilitySummary {
  const netProductSales = round2(num(row.net_product_sales));
  const cogs = round2(num(row.cogs));
  const grossProfit = round2(netProductSales - cogs);
  const shippingIncome = round2(num(row.shipping_income));
  const courierExpense = round2(num(row.courier_expense));
  const packagingExpense = round2(num(row.packaging_expense));
  const gatewayFees = round2(num(row.gateway_fees));
  const marketplaceCommission = round2(num(row.commission));
  const netContributionProfit = round2(grossProfit + shippingIncome - courierExpense - packagingExpense - gatewayFees - marketplaceCommission);
  return {
    totalOrders: num(row.total_orders), completedOrders: num(row.completed_orders), cancelledOrders: num(row.cancelled_orders),
    refundCount: num(row.refund_count), grossProductSales: round2(num(row.gross_product_sales)),
    discounts: round2(num(row.discounts)), productRefunds: round2(num(row.product_refunds)), netProductSales,
    cogs, restockedCost: round2(num(row.restocked_cost)), grossProfit, shippingIncome, courierExpense, packagingExpense,
    gatewayFees, marketplaceCommission, netContributionProfit,
    grossMarginPercent: netProductSales > 0 ? round2(grossProfit / netProductSales * 100) : null,
    contributionMarginPercent: netProductSales > 0 ? round2(netContributionProfit / netProductSales * 100) : null,
  };
}

export async function getProfitabilitySummary(businessId: number, filters: ProfitabilityFilters) {
  const [row] = await getRecordedProfitabilityRows(businessId, filters, "total", true);
  return recordedSummary(row ?? {});
}

export async function getRecordedBusinessSales(businessId: number, filters: ProfitabilityFilters) {
  const [row] = await getRecordedProfitabilityRows(businessId, filters, "total", false);
  return recordedSummary(row ?? {});
}

export async function getProfitabilityTrends(businessId: number, filters: ProfitabilityFilters): Promise<TrendPoint[]> {
  const rows = await getRecordedProfitabilityRows(businessId, filters, "day", true);
  return rows.map((row) => {
    const { netProductSales, cogs, grossProfit, shippingIncome, netContributionProfit, completedOrders } = recordedSummary(row);
    return { date: String(row.key), netProductSales, cogs, grossProfit, shippingIncome,
      netContribution: netContributionProfit, orders: completedOrders };
  });
}

// ---------------------------------------------------------------------------
// Product profitability (§8.6) — order-time prices and consumed batch costs
// ---------------------------------------------------------------------------

export async function getProfitabilityProducts(
  businessId: number,
  filters: ProfitabilityFilters,
  options: {
    page?: number | undefined;
    pageSize?: number | undefined;
    sort?: string | undefined;
  } = {},
): Promise<{
  rows: ProductProfitRow[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize ?? 25));
  const offset = (page - 1) * pageSize;
  const tz = await getBusinessTimezone(db, businessId);
  const scope = scopeConditions(businessId, filters, true);
  const pop = sql`(${scope}) and ${eventWindow(sql`s.created_at`, filters, tz)}`;
  const refundDates = eventWindow(sql`r.created_at`, filters, tz);
  const orderClause =
    options.sort === "margin"
      ? sql`order by margin_percent desc nulls last, v.variant_id`
      : options.sort === "losses"
        ? sql`order by gross_profit asc, v.variant_id`
        : sql`order by gross_profit desc, v.variant_id`;

  const result = await db.execute(sql`
    with orders as materialized (
      select s.id, ${merchandiseRevenueSql} as merchandise
      from sales s where ${pop} and s.status in ('completed', 'refunded')
    ), line_values as (
      select s.id as sale_id, si.id, si.variant_id, si.quantity::numeric, si.cost_at_sale, s.merchandise,
        greatest(0, si.line_total - coalesce((
          select sum((a->>'amount')::numeric) from jsonb_array_elements(si.price_adjustments) a
          where a->>'kind' in ('group', 'promotion')
        ), 0) - coalesce((
          select sum((t->>'amount')::numeric) from jsonb_array_elements(si.tax_detail) t
          where t->>'isInclusive' = 'true'
        ), 0)) as weight
      from orders s join sale_items si on si.sale_id = s.id and si.business_id = ${businessId}
    ), weights as (
      select *, case when sum(weight) over (partition by sale_id) > 0 then weight else quantity end as basis
      from line_values
    ), shares as (
      select *, sum(basis) over (partition by sale_id order by id) as cumulative,
        nullif(sum(basis) over (partition by sale_id), 0) as denominator
      from weights
    ), sales_agg as (
      select variant_id, sum(quantity) as qty_sold,
        sum(round(merchandise * cumulative / denominator, 2)
          - round(merchandise * (cumulative - basis) / denominator, 2)) as gross_revenue,
        sum(cost_at_sale * quantity) as cogs
      from shares group by variant_id
    ),
    refund_lines as (
      select r.id as refund_id, ri.id as line_id, si.variant_id, ri.quantity::numeric as quantity,
        greatest(0, coalesce(ri.refund_total, 0)) as weight,
        ${netRefundSql(sql`r.refund_total`, sql`s.vat`, sql`s.final_total`)} as refunded,
        case when r.status = 'restock' then si.cost_at_sale * ri.quantity::numeric else 0 end as restocked
      from sale_refunds r
      join sales s on s.id = r.sale_id and s.business_id = r.business_id
      join sale_refund_items ri on ri.refund_id = r.id and ri.business_id = r.business_id
      join sale_items si on si.id = ri.sale_item_id and si.sale_id = s.id and si.business_id = s.business_id
      where ${scope} and ${refundDates} and s.status in ('completed', 'refunded')
    ), refund_agg as (
      select variant_id, sum(quantity) as return_qty, sum(net_refund) as refunded, sum(restocked) as restocked
      from (${allocatedRefundLinesSql}) refunds group by variant_id
    )
    select count(*) over () as total_rows,
      v.variant_id,
      p.name as product_name,
      vol.option_label as variant_options,
      concat(p.name, case when vol.option_label is not null and btrim(vol.option_label) <> '' then concat(' (', vol.option_label, ')') else '' end) as variant_name,
      pv.sku,
      c.name as category_name,
      coalesce(sa.qty_sold, 0) - coalesce(ra.return_qty, 0) as quantity_sold,
      coalesce(sa.gross_revenue, 0) as gross_revenue,
      coalesce(ra.return_qty, 0) as return_qty,
      coalesce(ra.refunded, 0) as refunded_revenue,
      coalesce(sa.cogs, 0) - coalesce(ra.restocked, 0) as cogs,
      coalesce(ra.restocked, 0) as restocked_cost,
      case when coalesce(sa.gross_revenue, 0) > coalesce(ra.refunded, 0) then
        1 - (coalesce(sa.cogs, 0) - coalesce(ra.restocked, 0)) / (sa.gross_revenue - coalesce(ra.refunded, 0))
      end as margin_percent,
      (coalesce(sa.gross_revenue, 0) - coalesce(ra.refunded, 0)) - (coalesce(sa.cogs, 0) - coalesce(ra.restocked, 0)) as gross_profit
    from (select variant_id from sales_agg union select variant_id from refund_agg) v
    left join sales_agg sa on sa.variant_id = v.variant_id
    join product_variants pv on pv.id = v.variant_id and pv.business_id = ${businessId}
    join products p on p.id = pv.product_id and p.business_id = ${businessId}
    left join categories c on c.id = p.category_id and c.business_id = p.business_id
    ${variantOptionsJoinSql("pv", "vol")}
    left join refund_agg ra on ra.variant_id = v.variant_id
    ${orderClause}
    limit ${pageSize} offset ${offset}
  `);

  const first = (result.rows[0] ?? {}) as Record<string, unknown>;
  const total = result.rows.length > 0 ? num(first.total_rows) : 0;
  const rows = result.rows.map((raw) => {
    const row = raw as Record<string, unknown>;
    const netRevenue = round2(num(row.gross_revenue) - num(row.refunded_revenue));
    const grossProfit = round2(netRevenue - num(row.cogs));
    return {
      variantId: num(row.variant_id),
      productName: String(row.product_name ?? "—"),
      variantOptions: (row.variant_options as string | null) ?? null,
      variantName: (row.variant_name as string | null) ?? null,
      sku: String(row.sku ?? "—"),
      categoryName: row.category_name ? String(row.category_name) : null,
      quantitySold: num(row.quantity_sold),
      grossRevenue: round2(num(row.gross_revenue)),
      refundedRevenue: round2(num(row.refunded_revenue)),
      netRevenue,
      cogs: round2(num(row.cogs)),
      restockedCost: round2(num(row.restocked_cost)),
      grossProfit,
      marginPercent:
        netRevenue > 0 ? round2((grossProfit / netRevenue) * 100) : null,
      returnQuantity: num(row.return_qty),
    };
  });

  return { rows, total, page, pageSize };
}

// ---------------------------------------------------------------------------
// Channel profitability (§8.7)
// ---------------------------------------------------------------------------

export async function getProfitabilityChannels(businessId: number, filters: ProfitabilityFilters): Promise<ChannelProfitRow[]> {
  const rows = await getRecordedProfitabilityRows(businessId, filters, "channel", true);
  return rows.map((row) => {
    const { netProductSales, cogs, grossProfit, shippingIncome, courierExpense, packagingExpense,
      gatewayFees, marketplaceCommission, netContributionProfit, completedOrders } = recordedSummary(row);
    return { channel: String(row.key), orders: completedOrders, netProductSales, cogs, grossProfit, shippingIncome,
      courierExpense, packagingExpense, gatewayFees, marketplaceCommission, netContribution: netContributionProfit };
  }).sort((a, b) => b.orders - a.orders);
}

// ---------------------------------------------------------------------------
// Channel-scoped operating expenses (§8.3) — clearly-labelled ESTIMATE
// ---------------------------------------------------------------------------

export async function getProfitabilityExpenses(
  businessId: number,
  filters: ProfitabilityFilters,
): Promise<{ rows: ChannelExpenseRow[]; total: number }> {
  const conditions = [
    eq(expenses.businessId, businessId),
    // Soft-voided expenses never count toward channel profitability.
    isNull(expenses.deletedAt),
  ];
  if (filters.locationId !== undefined) conditions.push(eq(expenses.locationId, filters.locationId));
  if (filters.accessibleLocationIds) conditions.push(filters.accessibleLocationIds.length
    ? inArray(expenses.locationId, filters.accessibleLocationIds) : sql`false`);
  if (filters.from) conditions.push(gte(expenses.expenseDate, filters.from));
  if (filters.to) conditions.push(lte(expenses.expenseDate, filters.to));
  // Shared expenses have no storefront key. Never allocate them to every store.
  if (filters.storefrontId !== undefined) conditions.push(sql`false`);
  // Scope: explicit channel, else all (NULL = shared across channels).
  if (filters.channel) {
    conditions.push(
      sql`(${expenses.channel} = ${filters.channel} or ${expenses.channel} is null)`,
    );
  }
  const rows = await db
    .select({
      categoryId: expenses.categoryId,
      categoryName: expenseCategories.categoryName,
      channel: expenses.channel,
      amount: sql<number>`coalesce(sum(${expenses.amount}), 0)::float8`,
    })
    .from(expenses)
    .leftJoin(
      expenseCategories,
      and(
        eq(expenses.categoryId, expenseCategories.id),
        eq(expenseCategories.businessId, businessId),
      ),
    )
    .where(and(...conditions))
    .groupBy(expenses.categoryId, expenseCategories.categoryName, expenses.channel)
    .orderBy(desc(sql`coalesce(sum(${expenses.amount}), 0)`));

  const mapped = rows.map((r) => ({ ...r, amount: round2(num(r.amount)) }));
  return {
    rows: mapped,
    total: round2(mapped.reduce((sum, r) => sum + r.amount, 0)),
  };
}

import { createHmac } from "node:crypto";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { registerAccess } from "./registerOperations.js";
import { dateRangeSchema } from "../reports/reports.validation.js";
import * as reports from "../reports/reports.service.js";
import {
  getExpenseCategories,
  createExpenseInTx,
} from "../expenses/expenses.service.js";
import { expenseWriteSchema } from "../expenses/expenses.schema.js";
import { addOrderPackage, shipOrder } from "../commerce/fulfillment.service.js";
import { applyFulfillmentTransitionInTx } from "../commerce/orders.service.js";

type Actor = Awaited<ReturnType<typeof registerAccess>>;
const installed = async () =>
  !!(
    await pool.query(
      "SELECT to_regclass('native_office_operations') AS installed",
    )
  ).rows[0].installed;
export async function officeEnabled() {
  return (
    !env.syncEnabled &&
    (env.nativeDailyReports ||
      env.nativeExpenses ||
      env.nativeFinance ||
      env.nativeCommissions ||
      env.nativeLoyalty ||
      env.nativeWarranties ||
      env.nativeFulfillment ||
      env.nativeAlerts) &&
    (await installed())
  );
}
function permissions({ can }: Actor) {
  const expenses = env.nativeExpenses && can("expenses.view");
  const orders = env.nativeFulfillment && can("orders.view");
  const sales = can("reports.sales.view");
  const costs = can("reports.expense.view");
  const stock = can("reports.inventory.view");
  const customers = can("reports.financial.view");
  const suppliers = can("reports.purchase.view");
  return {
    sections: {
      day:
        env.nativeDailyReports &&
        (sales || costs || stock || customers || suppliers),
      expenses,
      finance:
        env.nativeFinance && can("finance.view") && can("finance.journal.view"),
      commissions: env.nativeCommissions && can("commission.view"),
      loyalty:
        env.nativeLoyalty && can("loyalty.view") && can("customers.view"),
      warranties: env.nativeWarranties && can("warranty.view"),
      orders,
      alerts: env.nativeAlerts && can("inventory.view") && can("products.view"),
    },
    sales,
    costs,
    stock,
    customers,
    suppliers,
    expense: expenses && env.nativeExpenseEntry && can("expenses.create"),
    process: orders && env.nativeOrderProcess && can("orders.process"),
    pack: orders && env.nativeOrderPack && can("orders.pack"),
    ready: orders && env.nativeOrderReady && can("orders.ready_to_ship"),
    dispatch: orders && env.nativeOrderShip && can("orders.ship"),
  };
}
const key = z.uuid(),
  id = z.number().int().positive().max(2147483647);
const text = z.string().trim().min(1).max(80);
const order = { key, id, tag: z.string().length(64) };
const request = z.union([
  z.object({ action: z.literal("menu") }).strict(),
  z
    .object({
      action: z.literal("list"),
      section: z.enum([
        "day",
        "expenses",
        "finance",
        "commissions",
        "loyalty",
        "warranties",
        "orders",
        "alerts",
      ]),
      query: z.string().trim().max(80).default(""),
      after: z.number().int().min(0).max(2147483647).default(0),
      period: z.enum(["today", "yesterday"]).default("today"),
    })
    .strict(),
  z.object({ action: z.literal("recover"), key }).strict(),
  z
    .object({
      action: z.literal("expense"),
      key,
      title: text,
      category: id.nullable(),
      cents: z.number().int().min(1).max(999999999),
      day: z.iso.date(),
    })
    .strict(),
  z.object({ action: z.enum(["process", "ready"]), ...order }).strict(),
  z.object({ action: z.literal("pack"), ...order, packageType: text }).strict(),
  z
    .object({
      action: z.literal("dispatch"),
      ...order,
      courier: text,
      tracking: text,
    })
    .strict(),
]);
type Write = Exclude<
  z.output<typeof request>,
  { action: "list" | "menu" | "recover" }
>;
type List = Extract<z.output<typeof request>, { action: "list" }>;
const deny = () => new ForbiddenError("Check your branch and permissions.");
const stale = () =>
  new ConflictError("This record changed. Refresh before continuing.");
const digest = (d: unknown) =>
  createHmac("sha256", env.jwtSecret)
    .update(JSON.stringify(["office", d]))
    .digest("hex");
const today = async (b: number) =>
  (await reports.getDateBounds(b, dateRangeSchema.parse({ period: "today" })))
    .startDateOnly;

async function summary(actor: Actor, period: List["period"]) {
  const { b, l } = actor,
    p = permissions(actor);
  const params = dateRangeSchema.parse({ period, limit: 1 });
  const { startDateOnly: day } = await reports.getDateBounds(b, params);
  const range = {
    ...params,
    period: "custom" as const,
    startDate: day,
    endDate: day,
  };
  const metrics: { label: string; value: number; unit: string }[] = [];
  function add(label: string, value: unknown, unit = "money") {
    if (value == null || !Number.isFinite(Number(value)))
      throw new Error("Report value unavailable");
    metrics.push({ label, value: Number(value), unit });
  }
  // These are the same location-scoped reports used by the web POS.
  if (p.sales) {
    const { totals: s } = await reports.getSalesSummaryReport(b, range, l);
    add("Invoices", s.total_invoices, "count");
    add("Gross sales", s.total_gross_sales);
    add("Refunds", s.total_refunds);
    add("Discounts", s.total_discount);
    add("Net sales", s.total_net_sales);
    const { totals: r } = await reports.getRegisterCloseReport(b, range, l);
    add("Closed drawers · expected", r.expectedCash);
    add("Closed drawers · counted", r.countedCash);
    add("Cash difference", r.difference);
  }
  if (p.costs)
    add(
      "Expenses",
      (await reports.getExpenseTotals(b, day, day, l)).grandTotal,
    );
  if (p.stock)
    add(
      "Stock now · base units",
      (await reports.getStockReport(b, range, l)).valuation.totalUnits,
      "quantity",
    );
  if (p.customers)
    add(
      "Customer dues now",
      (await reports.getCustomerReceivablesTotals(b, l)).totalReceivable,
    );
  if (p.suppliers) {
    const { totals } = await reports.getSupplierPayablesReport(b, l, false);
    add("Supplier dues now", totals.totalPayable);
    if (Number(totals.excludedCurrencyOrders))
      add(
        "Other currency orders excluded",
        totals.excludedCurrencyOrders,
        "count",
      );
  }
  return { day, metrics, rows: [] };
}

type Order = {
  id: number;
  invoice: string;
  channel: string;
  external: string;
  state: string;
  packages: number;
  shipment: boolean;
  total: string;
  due: string;
  items: string;
};
async function orders(
  tx: Tx,
  a: Actor,
  query: string,
  after: number,
  exact?: number,
) {
  const { b, l } = a,
    p = permissions(a);
  const { rows } =
    await tx.execute(sql`SELECT s.id,s.invoice_number invoice,s.channel,coalesce(nullif(s.external_order_number,''),s.external_order_id) external,
 s.external_order_id,s.xmin::text revision,s.fulfillment_status state,s.final_total total,s.due_amount due,
 (SELECT count(*)::int FROM sale_packages k WHERE k.sale_id=s.id AND k.business_id=s.business_id) packages,
 EXISTS(SELECT FROM sale_shipments h WHERE h.sale_id=s.id AND h.business_id=s.business_id) shipment,
 (SELECT string_agg(concat(concat_ws(' / ',p.name,nullif(v.sku,'')),' × ',i.quantity),' · ' ORDER BY i.id) FROM sale_items i JOIN product_variants v
 ON v.id=i.variant_id AND v.business_id=i.business_id JOIN products p ON p.id=v.product_id AND p.business_id=i.business_id WHERE i.sale_id=s.id AND i.business_id=s.business_id) items
 FROM sales s WHERE s.business_id=${b} AND s.location_id=${l} AND s.channel IN ('custom_storefront','woocommerce')
 AND EXISTS(SELECT FROM sale_items m WHERE m.sale_id=s.id AND m.business_id=s.business_id)
 AND s.pickup_storefront_id IS NULL AND s.status='completed' AND s.fulfillment_status IN ('confirmed','unfulfilled','processing','packed','ready_to_ship','shipped')
 AND ${exact ? sql`s.id=${exact}` : sql`(${after}=0 OR s.id<${after}) AND (strpos(lower(concat_ws(' ',s.invoice_number,s.external_order_number,s.external_order_id)),lower(${query}::text))>0)`}
 ORDER BY s.id DESC LIMIT 26 ${exact ? sql`FOR UPDATE OF s` : sql``}`);
  return (rows as unknown as Order[]).map((r) => {
    const actions: string[] = [];
    if (["confirmed", "unfulfilled"].includes(r.state) && p.process)
      actions.push("process");
    if (r.state === "processing" && !r.packages && p.pack) actions.push("pack");
    if (["processing", "packed"].includes(r.state) && r.packages && p.ready)
      actions.push("ready");
    if (r.state === "ready_to_ship" && r.packages && !r.shipment && p.dispatch)
      actions.push("dispatch");
    return {
      record: r,
      view: {
        id: r.id,
        title: [r.invoice, r.external, r.channel.replaceAll("_", " ")]
          .filter(Boolean)
          .join(" · "),
        detail: [
          r.state.replaceAll("_", " "),
          r.items,
          r.packages + (r.packages === 1 ? " package" : " packages"),
          "Total " + r.total,
          "Due " + r.due,
        ]
          .filter(Boolean)
          .join(" · "),
        tag: digest([a.owner, r]),
        actions,
      },
    };
  });
}

async function list(a: Actor, c: List) {
  const { b, l } = a;
  if (!permissions(a).sections[c.section]) throw deny();
  if (c.section === "day") return summary(a, c.period);
  if (c.section === "orders")
    return db.transaction(async (tx) => ({
      rows: (await orders(tx, a, c.query, c.after)).map((o) => o.view),
    }));
  const source =
    c.section === "expenses"
      ? sql`
 SELECT e.id,e.title,concat(e.expense_date,' · ',e.amount,' · ',e.payment_status,' · ',coalesce(ec.category_name,'Uncategorized')) detail
 FROM expenses e LEFT JOIN expense_categories ec ON ec.id=e.category_id AND ec.business_id=e.business_id
 WHERE e.business_id=${b} AND e.location_id=${l} AND e.deleted_at IS NULL`
      : c.section === "finance"
        ? sql`
 SELECT j.id,concat(j.entry_no,' · ',j.source_type) title,concat(j.entry_date,' · ',j.status,' · Debit ',sum(x.debit),' · Credit ',sum(x.credit)) detail
 FROM journal_entries j JOIN journal_entry_lines x ON x.entry_id=j.id AND x.business_id=j.business_id
 WHERE j.business_id=${b} AND j.status IN ('posted','reversed') AND x.location_id=${l} GROUP BY j.id`
        : c.section === "commissions"
          ? sql`
 SELECT e.id,concat(s.invoice_number,' · ',e.rule_name_snapshot) title,concat(e.status,' · ',e.amount,' · Staff #',e.salesperson_user_id) detail
 FROM commission_entries e JOIN sales s ON s.id=e.sale_id AND s.business_id=e.business_id
 WHERE e.business_id=${b} AND s.location_id=${l}`
          : c.section === "loyalty"
            ? sql`
 SELECT c.id,c.name title,concat(sum(g.points),' points · Business balance') detail
 FROM customers c JOIN loyalty_ledger g ON g.business_id=c.business_id AND g.customer_id=c.id
 WHERE c.business_id=${b} AND EXISTS(SELECT FROM sales s WHERE s.business_id=c.business_id AND s.customer_id=c.id AND s.location_id=${l} AND s.status='completed')
 GROUP BY c.id`
            : c.section === "warranties"
              ? sql`
 SELECT w.id,concat_ws(' · ',w.warranty_number,s.invoice_number,w.serial_number) title,
 concat(CASE WHEN w.status<>'active' THEN w.status WHEN w.expiry_date<now() THEN 'expired' WHEN w.expiry_date<now()+interval '30 days' THEN 'expiring' ELSE 'active' END,
 ' · ',w.provider,' · Ends ',to_char(w.expiry_date,'YYYY-MM-DD')) detail
 FROM customer_warranties w JOIN sales s ON s.id=w.sale_id AND s.business_id=w.business_id WHERE w.business_id=${b} AND w.location_id=${l}`
              : sql`
 SELECT i.id,concat_ws(' · ',p.name,v.sku) title,concat('Available ',i.quantity-i.reserved_quantity,' · Alert level ',v.alert_quantity) detail
 FROM inventory_stock i JOIN product_variants v ON v.id=i.variant_id AND v.business_id=i.business_id
 JOIN products p ON p.id=v.product_id AND p.business_id=i.business_id
 WHERE i.business_id=${b} AND i.location_id=${l} AND i.quantity-i.reserved_quantity<=v.alert_quantity AND v.status='active' AND p.status='active'`;
  const { rows } =
    await db.execute(sql`SELECT * FROM (${source}) d WHERE (${c.after}=0 OR d.id<${c.after})
 AND strpos(lower(concat_ws(' ',title,detail)),lower(${c.query}::text))>0 ORDER BY d.id DESC LIMIT 26`);
  return { rows };
}
async function apply(tx: Tx, a: Actor, c: Write) {
  const { b, l, u } = a;
  if (c.action === "expense") {
    if (c.day !== (await today(b))) throw stale();
    if (c.category !== null) {
      const category = await tx.execute(
        sql`SELECT id FROM expense_categories WHERE id=${c.category} AND business_id=${b} AND archived_at IS NULL FOR SHARE`,
      );
      if (!category.rows.length) throw stale();
    }
    const data = expenseWriteSchema.parse({
      title: c.title,
      expense_date: c.day,
      amount: c.cents / 100,
      category_id: c.category,
      payment_method: "Cash",
      record_as: "unpaid",
    });
    const e = await createExpenseInTx(
      tx,
      b,
      l,
      u,
      a.role === "owner",
      data,
      c.day,
    );
    if (
      e.paymentStatus !== "unpaid" ||
      Number(e.paidAmount) !== 0 ||
      Math.round(Number(e.amount) * 100) !== c.cents
    )
      throw stale();
    return {
      document: e.id,
      status: "Expense recorded · Unpaid",
      cents: c.cents,
    };
  }
  const [entry] = await orders(tx, a, "", 0, c.id);
  if (
    !entry ||
    entry.view.tag !== c.tag ||
    !entry.view.actions.includes(c.action)
  )
    throw stale();
  const r = entry.record;
  const state =
    c.action === "process"
      ? "processing"
      : c.action === "ready"
        ? "ready_to_ship"
        : c.action === "dispatch"
          ? "shipped"
          : "packed";
  if (c.action === "dispatch")
    await shipOrder(
      b,
      c.id,
      u,
      { courierName: c.courier, trackingNumber: c.tracking },
      tx,
    );
  else {
    if (c.action === "pack")
      await addOrderPackage(b, c.id, u, { packageType: c.packageType }, tx);
    await applyFulfillmentTransitionInTx(tx, b, c.id, state, {
      actorUserId: u,
    });
  }
  const [updated] = await orders(tx, a, "", 0, c.id);
  if (
    !updated ||
    updated.record.state !== state ||
    updated.record.total !== r.total ||
    updated.record.due !== r.due ||
    updated.record.items !== r.items ||
    updated.record.packages !== r.packages + (c.action === "pack" ? 1 : 0) ||
    (c.action === "dispatch" && !updated.record.shipment)
  )
    throw stale();
  return {
    document: r.id,
    status: r.invoice + " · " + state.replaceAll("_", " "),
  };
}
export async function officeOperation(
  header: string | undefined,
  input: unknown,
) {
  if (env.syncEnabled) throw deny();
  const a = await registerAccess(header, true);
  if (!(await installed())) throw deny();
  const { b, l, u, t, owner } = a,
    p = permissions(a),
    c = request.parse(input);
  if (c.action === "menu") {
    const [shop] = (
      await pool.query("SELECT currency FROM businesses WHERE id=$1", [b])
    ).rows;
    return {
      sections: Object.keys(p.sections).filter(
        (k) => p.sections[k as keyof typeof p.sections],
      ),
      today: await today(b),
      currency: shop.currency,
      expense: p.expense,
      categories: p.expense
        ? (await getExpenseCategories(b)).map((r) => ({
            id: r.id,
            name: r.categoryName,
          }))
        : [],
    };
  }
  if (c.action === "list") return list(a, c);
  const hash = digest(c);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${c.key},114))`,
    );
    const [prior] = (
      await tx.execute(
        sql`SELECT owner_hash,request_hash,receipt FROM native_office_operations WHERE op=${c.key}`,
      )
    ).rows;
    if (prior) {
      if (
        prior.owner_hash !== owner ||
        (c.action !== "recover" && prior.request_hash !== hash)
      )
        throw stale();
      return prior.receipt;
    }
    if (c.action !== "recover" && !p[c.action]) throw deny();
    const receipt =
      c.action === "recover"
        ? { key: c.key, action: "cancelled", status: "Not recorded" }
        : { key: c.key, action: c.action, ...(await apply(tx, a, c)) };
    await tx.execute(sql`INSERT INTO native_office_operations(op,owner_hash,business_id,location_id,terminal_id,user_id,action,request_hash,receipt)
    VALUES(${c.key},${owner},${b},${l},${t},${u},${receipt.action},${hash},${JSON.stringify(receipt)}::jsonb)`);
    await recordAuditInTx(tx, {
      businessId: b,
      locationId: l,
      actorUserId: u,
      action: "office.native_" + receipt.action,
      entityType:
        c.action === "expense"
          ? "expense"
          : c.action === "recover"
            ? "operation"
            : "sale",
      entityId: "document" in receipt ? receipt.document : null,
      requestId: c.key,
      metadata: { terminalId: t, ...receipt },
    });
    return receipt;
  });
}

import { sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { storeIdentity } from "../../store/runtime.js";
import { ForbiddenError } from "../../utils/handleError.js";
import {
  variantNameSql,
  variantOptionsJoinSql,
} from "../../utils/variantDisplay.js";
import {
  getSalesSummary,
  getInvoiceDues,
  getNetProfit,
  getProductsSummary,
} from "../sales/dashboardMatrix.service.js";
import { loginSchema } from "./auth.validation.js";
import { authenticateUser } from "./auth.service.js";
import { verifyDevice } from "./deviceSessions.js";

function enabled() {
  if (!env.androidReads) throw new ForbiddenError("Android access is paused.");
}

// Authenticate before showing business names. This list is a selector only.
// Login and every subsequent read independently check the selected assignment.
export async function androidBranches(input: unknown) {
  enabled();
  if (!env.nativeEnrollmentEnabled)
    throw new ForbiddenError("Sign-in is paused.");
  const { user } = await authenticateUser(loginSchema.strict().parse(input));
  const store = storeIdentity();
  if (env.syncEnabled && !store) throw new ForbiddenError("Shop unavailable.");
  const { rows } = await pool.query(
    `SELECT b.id AS "businessId", b.name AS business,
    l.id AS "locationId", l.name AS branch,
    ($4::boolean AND b.mode<>'online_only') AS checkout,
    ($4::boolean AND b.mode<>'online_only' AND r.slug='owner') AS "canSetup"
    FROM business_memberships m JOIN roles r ON r.id=m.role_id AND r.business_id=m.business_id
    JOIN businesses b ON b.id=m.business_id AND b.status='active'
    JOIN locations l ON l.business_id=b.id AND l.status='active'
    WHERE m.user_id=$1 AND m.status='active'
      AND ($2::int IS NULL OR (b.id=$2 AND l.id=$3))
      AND (r.slug='owner' OR EXISTS (SELECT FROM user_location_assignments a
        WHERE a.business_id=b.id AND a.location_id=l.id AND a.user_id=$1))
    ORDER BY b.name,l.name,l.id`,
    [user.id, store?.businessId ?? null, store?.locationId ?? null, env.androidCheckout],
  );
  return rows;
}

async function reader(header?: string) {
  enabled();
  const s = await verifyDevice(header);
  if (s.platform !== "android" || (s.terminalId !== null && !env.androidCheckout))
    throw new ForbiddenError("Use an Android reader.");
  return {
    ...s,
    inventory:
      s.permissions.includes("inventory.view") &&
      s.permissions.includes("products.view"),
  };
}

export async function androidOverview(header?: string) {
  const {
    businessId: b,
    locationId: l,
    permissions,
    inventory,
  } = await reader(header);
  const {
    rows: [branch],
  } = await pool.query(
    `SELECT b.name AS business,l.name AS branch,b.currency,b.timezone,
      (now() AT TIME ZONE b.timezone)::date::text AS day
    FROM businesses b JOIN locations l ON l.business_id=b.id WHERE b.id=$1 AND l.id=$2`,
    [b, l],
  );
  const [sales, profit, dues, stock, orders] = await Promise.all([
    permissions.includes("reports.sales.view")
      ? getSalesSummary(b, "today", l)
      : null,
    permissions.includes("reports.profit.view")
      ? getNetProfit(b, "today", l)
      : null,
    permissions.includes("reports.financial.view")
      ? getInvoiceDues(b, l)
      : null,
    inventory ? getProductsSummary(b, l) : null,
    permissions.includes("orders.view")
      ? pool.query(
          `SELECT invoice_number AS invoice, channel,
      fulfillment_status AS fulfillment,status,payment_status AS payment,final_total AS total
      FROM sales WHERE business_id=$1 AND location_id=$2 AND channel IN ('woocommerce','custom_storefront')
      ORDER BY created_at DESC,id DESC LIMIT 30`,
          [b, l],
        )
      : null,
  ]);
  return {
    ...branch,
    businessId: b,
    locationId: l,
    refreshedAt: new Date().toISOString(),
    sales: sales?.rows[0]?.current_net_sales ?? null,
    profit: profit?.rows[0]?.current_net_profit ?? null,
    dues: dues?.rows[0]?.current_due ?? null,
    low: stock?.rows[0]?.low_stock ?? null,
    out: stock?.rows[0]?.stock_out ?? null,
    inventory,
    orders: orders?.rows ?? null,
  };
}

const search = z
  .object({
    q: z.string().trim().max(120).default(""),
    barcode: z.string().trim().min(1).max(120).optional(),
    after: z.coerce.number().int().min(0).max(2147483647).default(0),
  })
  .strict();

export async function androidProducts(
  header: string | undefined,
  input: unknown,
) {
  const { businessId: b, locationId: l, inventory } = await reader(header);
  if (!inventory) throw new ForbiddenError("Inventory access required.");
  const { q, barcode, after } = search.parse(input);
  const term = "%" + q + "%";
  const match = barcode
    ? sql`v.barcode=${barcode}`
    : sql`(p.name ILIKE ${term} OR v.sku ILIKE ${term} OR v.barcode ILIKE ${term})`;
  const { rows } =
    await db.execute(sql`SELECT v.id, ${variantNameSql(sql`p.name`, sql`options.option_label`)} AS name,
      v.sku,v.barcode,coalesce(s.quantity,0) AS quantity,v.alert_quantity AS alert
    FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    LEFT JOIN inventory_stock s ON s.business_id=v.business_id AND s.variant_id=v.id AND s.location_id=${l}
    ${variantOptionsJoinSql("v", "options")}
    WHERE v.business_id=${b} AND p.status='active' AND v.status='active' AND v.id>${after} AND ${match}
    ORDER BY v.id LIMIT 31`);
  return { items: rows.slice(0, 30), more: rows.length > 30 };
}

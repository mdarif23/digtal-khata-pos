import {monitor} from "./operations.js";
import type { Request } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { sales } from "../../db/schema/sales.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { getEntitlements, planHasFeature } from "../../services/entitlements.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { queueWhere as q } from "../commerce/storefrontScope.js";
import { getStorefrontDetail, listStorefronts } from "./storefronts.service.js";

export async function workspaceAccess(req: Request, businessId: number) {
  const ent = await getEntitlements(businessId);
  const has = (key: string) => callerHasPermission(req, key);
  const full = req.subscriptionAccess?.accessMode === "full";
  const manage = full && has("storefront.manage");
  const reports = has("reports.sales.view") || has("finance.overview.view");
  const hosted = planHasFeature(ent, "hostedStorefront");
  return {
    manage,
    design: manage || (full && has("storefront.design")),
    catalog: manage || (full && has("products.edit") && has("products.view")),
    orders: has("orders.view"),
    customers: has("customers.view"),
    marketing: has("promotions.view"),
    reports,
    domains: manage && planHasFeature(ent, "storefrontCustomDomains"),
    tracking:manage && planHasFeature(ent,"storefrontAnalytics"),
    premium: planHasFeature(ent, "premiumThemes"),
    hosted,
    limit: ent.plan?.limits?.maxStorefronts ?? null,
  };
}

export async function workspaceDetail(req: Request, businessId: number, storeId: number) {
  const [store, access] = await Promise.all([
    getStorefrontDetail(businessId, storeId),
    workspaceAccess(req, businessId),
  ]);
  const locations = callerHasPermission(req, "*")
    ? undefined
    : await listAccessibleLocationIds(businessId, req.user!.id, false);
  const count = (where: typeof q.open) => sql<number>`count(*) filter(where ${where})::int`;
  const [queues] = access.orders
    ? await db
        .select({
          open: count(q.open),
          confirmation: count(q.confirmation),
          dispatch: count(q.dispatch),
          pickup: count(q.pickup),
          failed: count(q.failed),
          returns: count(q.returns),
          cod: count(q.cod),
          codDue: sql<number>`coalesce(sum(${sales.dueAmount}) filter(where ${q.cod}),0)::float`,
        })
        .from(sales)
        .where(
          and(
            eq(sales.businessId, businessId),
            eq(sales.channel, "custom_storefront"),
            eq(sales.originStorefrontId, storeId),
            locations ? inArray(sales.locationId, locations) : undefined,
          ),
        )
    : [];
  return {
    ...store,
    access,
    operations: !locations && access.reports && access.orders ? await monitor(businessId,storeId).catch(()=>{
      console.error("storefront.monitor_unavailable",{storeId});return null;
    }):undefined,
    queues: queues ? { ...queues, codDue: access.reports ? queues.codDue : null } : null,
  };
}

export async function workspaceIndex(req: Request, businessId: number) {
  const [stores, access] = await Promise.all([
    listStorefronts(businessId),
    workspaceAccess(req, businessId),
  ]);
  const rows = [];
  // Bound simultaneous readiness work for businesses with several sites.
  for (let i = 0; i < stores.length; i += 3) {
    rows.push(
      ...(await Promise.all(
        stores.slice(i, i + 3).map(async (summary) => {
          const detail = await getStorefrontDetail(businessId, summary.id);
          const health = detail.readiness;
          const tokens = (detail.draftConfig as { tokens?: { primaryColor?: string } } | null)?.tokens;
          return {
            ...summary,
            changed: detail.changed,
            color: tokens?.primaryColor,
            purchasable: health.purchasable,
            attention: health.checks.filter((c) => c.status !== "pass").length,
          };
        }),
      )),
    );
  }
  return { access, stores: rows };
}

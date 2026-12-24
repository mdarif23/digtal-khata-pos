import { assignedSites, manageableKeys } from "./channelScope.js";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { locations } from "../../db/schema/locations.js";
import type { Tx, DbLike } from "../../services/audit.js";
import { assertFeature, getEntitlements, planHasFeature } from "../../services/entitlements.js";
import { computeSubscriptionState } from "../../utils/subscription.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { integrationPaused } from "../../config/integrationStops.js";
import { ConflictError, ForbiddenError } from "../../utils/handleError.js";

// Serialize credential changes with the business-mode transaction.
export async function lockOnlineAccess(
  tx: Tx,
  businessId: number,
  feature: "storefrontApi" | "advancedWebhooks",
) {
  const result = await tx.execute(sql`SELECT id FROM businesses WHERE id=${businessId}
    AND status='active' AND mode<>'physical_only' FOR UPDATE`);
  if (!result.rowCount) throw new ConflictError("Check the business status and online mode.");
  const access = await getEntitlements(businessId, tx);
  if (computeSubscriptionState(access.subscription).accessMode !== "full")
    throw new ForbiddenError("Renew the subscription first.");
  await assertFeature(access, feature);
  if (feature === "storefrontApi" && integrationPaused("KEYS", businessId))
    throw new ForbiddenError("Key issuance is paused.");
  return access;
}

type Mode = "physical_only" | "online_only" | "omnichannel";
type Site = { id: number; name: string; status: string };
type Review = {
  mode: Mode;
  name: string;
  stamp: string;
  stores: Site[];
  hosted: Site[];
  keys: number;
  hooks: number;
  keyIds: number[];
  hookIds: number[];
  shifts: number;
  carts: number;
  allocations: number;
  conflicts: number;
  terminals: number;
  hookSlots: number;
  orders: number;
  holds: number;
  unpaid: number;
  orderStamp: number;
  sources: number;
  registers: number;
  lastApiUse: string | null;
};

// The same query drives previews and the final check inside the locked mode transaction.
export async function modeReview(reader: DbLike, id: number) {
  const result = await reader.execute<Review>(sql`
    SELECT b.mode,b.name,b.updated_at::text stamp,
      (SELECT coalesce(json_agg(json_build_object('id',id,'name',name,'status',status) ORDER BY id),'[]')
       FROM integrations WHERE business_id=b.id AND status <> 'disconnected') stores,
      (SELECT coalesce(json_agg(json_build_object('id',id,'name',name,'status',status) ORDER BY id),'[]')
       FROM storefronts WHERE business_id=b.id AND archived_at IS NULL) hosted,
      (SELECT coalesce(json_agg(id ORDER BY id),'[]') FROM storefront_api_keys
       WHERE business_id=b.id AND revoked_at IS NULL AND suspended_at IS NULL AND (expires_at IS NULL OR expires_at>now())) "keyIds",
      (SELECT max(last_used_at) FROM storefront_api_keys WHERE business_id=b.id AND revoked_at IS NULL) "lastApiUse",
      (SELECT coalesce(json_agg(id ORDER BY id),'[]') FROM webhook_endpoints
       WHERE business_id=b.id AND status in ('active','verifying')) "hookIds",
      (SELECT count(*)::int FROM webhook_endpoints WHERE business_id=b.id AND status<>'archived') "hookSlots",
      (SELECT count(*)::int FROM register_sessions WHERE business_id=b.id AND status='open') shifts,
      (SELECT count(*)::int FROM held_sales WHERE business_id=b.id AND (expires_at IS NULL OR expires_at>now())) carts,
      (SELECT count(*)::int FROM offline_allocations WHERE business_id=b.id AND status='active') allocations,
      (SELECT count(*)::int FROM sync_conflicts WHERE business_id=b.id AND status='open') conflicts,
      (SELECT count(*)::int FROM pos_terminals WHERE business_id=b.id AND status='active') terminals,
      (SELECT count(*)::int FROM inventory_reservations WHERE business_id=b.id AND status='active') holds,
      (SELECT count(*)::int FROM locations WHERE business_id=b.id AND status='active') sources,
      (SELECT count(*)::int FROM registers WHERE business_id=b.id AND status='active') registers,
      o.*
    FROM businesses b CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE status='pending' OR
        (status='completed' AND fulfillment_status NOT IN ('delivered','picked_up','returned')))::int orders,
        count(*) FILTER (WHERE status IN ('pending','completed') AND due_amount>0)::int unpaid,
        coalesce(max(id),0) AS "orderStamp"
      FROM sales WHERE business_id=b.id AND channel IN ('custom_storefront','woocommerce')
    ) o WHERE b.id=${id}`);
  const row = result.rows[0];
  if (!row) throw new ConflictError("Business unavailable. Reload and try again.");
  const { keyIds, hookIds, stamp, orderStamp, lastApiUse, ...facts } = row;
  const revision = createHash("sha256")
    .update(JSON.stringify([id, stamp, orderStamp, keyIds, hookIds, facts]))
    .digest("hex");
  return { ...facts, revision, lastApiUse, keys: keyIds.length, hooks: hookIds.length };
}

export type ReviewInput = { revision?: string | undefined; devicesSynced?: boolean | undefined };
export function checkModeChange(
  review: Awaited<ReturnType<typeof modeReview>>,
  next: Mode,
  input: ReviewInput,
) {
  if (input.revision && input.revision !== review.revision)
    throw new ConflictError(
      "Business activity changed. Refresh the review before saving.",
      "MODE_REVIEW_STALE",
    );
  if (next === review.mode) return;
  if (next === "online_only") {
    if (review.shifts || review.carts || review.allocations || review.conflicts)
      throw new ConflictError(
        "Close shifts, finish held sales and reconcile offline stock and sync conflicts first.",
        "COUNTER_WORK_OPEN",
      );
    if (review.terminals && (!input.revision || !input.devicesSynced))
      throw new ConflictError(
        "Sync every terminal and confirm there are no offline sales waiting.",
        "TERMINAL_REVIEW_REQUIRED",
      );
  }
  if (next === "physical_only") {
    if (review.stores.length)
      throw new ConflictError(
        "Disconnect all integrations, including paused or failed connections.",
        "CHANNELS_CONNECTED",
      );
    if (review.hosted.length)
      throw new ConflictError(
        "Archive every hosted storefront, including drafts.",
        "HOSTED_STORES_OPEN",
      );
    if (review.orders || review.holds || review.unpaid)
      throw new ConflictError(
        "Resolve outstanding orders, payments and stock holds before closing online sales.",
        "ONLINE_WORK_OPEN",
      );
    if ((review.keys || review.hooks) && !input.revision)
      throw new ConflictError(
        "Review the API keys and webhooks that will be paused.",
        "MODE_REVIEW_REQUIRED",
      );
  }
}

export async function channelAccess(businessId: number, userId: number, permissions: readonly string[]) {
  const owner = permissions.includes("*");
  const has = (key: string) => owner || permissions.includes(key);
  const [impact, ent, assigned, branches] = await Promise.all([
    modeReview(db, businessId),
    getEntitlements(businessId),
    listAccessibleLocationIds(businessId, userId, owner),
    db
      .select({
        id: locations.id,
        name: locations.name,
        type: locations.locationType,
        isDefault: locations.isDefault,
      })
      .from(locations)
      .where(and(eq(locations.businessId, businessId), eq(locations.status, "active"))),
  ]);
  const sources = branches.filter((row) => assigned.includes(row.id));
  const full = computeSubscriptionState(ent.subscription).accessMode === "full";
  const online = impact.mode !== "physical_only";
  const limits = ent.plan?.limits;
  const quotas = {
    woo: { used: impact.stores.length, max: limits?.maxConnectedStores ?? null },
    hosted: { used: impact.hosted.length, max: limits?.maxStorefronts ?? null },
    webhooks: { used: impact.hookSlots, max: limits?.maxWebhookEndpoints ?? null },
  };
  function reason(
    permission: string,
    feature?: Parameters<typeof planHasFeature>[1],
    quota?: { used: number; max: number | null },
  ) {
    if (!has(permission)) return "permission";
    if (!full) return "subscription";
    if (feature && !online) return "mode";
    if (feature && !planHasFeature(ent, feature)) return "plan";
    if (quota && quota.max !== null && quota.used >= quota.max) return "limit";
    return null;
  }
  const canReview = has("settings.edit");
  const manageWoo = has("integrations.manage");
  const manageKeys = has("storefront.manage");
  // A mode reviewer needs the business-wide shutdown impact. Other operators
  // see the same key boundary as the list, including last-use metadata.
  const scopedKeys =
    manageKeys && !canReview
      ? (
          await db.execute<{ active: number; lastUse: string | null }>(sql`
        SELECT count(*) FILTER (WHERE suspended_at IS NULL AND (expires_at IS NULL OR expires_at>now()))::int AS active,
               max(last_used_at) AS "lastUse"
        FROM storefront_api_keys WHERE business_id=${businessId} AND revoked_at IS NULL
          AND ${manageableKeys(businessId, userId, owner)}`)
        ).rows[0]
      : undefined;
  const keySites = manageKeys
    ? (
        await db.execute<{ id: number; name: string }>(sql`SELECT id,name FROM integrations
    WHERE business_id=${businessId} AND platform='custom_storefront' AND status='connected'
    AND ${owner ? sql`true` : sql`id IN (${assignedSites(businessId, userId)})`} ORDER BY name,id`)
      ).rows
    : [];
  return {
    businessId,
    plan: ent.plan?.name ?? null,
    verifiedAt: new Date().toISOString(),
    impact: {
      ...impact,
      // The dedicated store list enforces assigned locations for operators.
      stores: canReview ? impact.stores : [],
      lastApiUse: canReview ? impact.lastApiUse : (scopedKeys?.lastUse ?? null),
      keys: canReview ? impact.keys : (scopedKeys?.active ?? 0),
      hosted: canReview || manageKeys || has("storefront.view") ? impact.hosted : [],
    },
    sources,
    quotas,
    manageWoo,
    manageKeys,
    keySites,
    webhookSummary:has("webhooks.view")&&has("webhooks.history")&&full?(await db.execute<{active:number;failed:number;delivered:number;issues:number}>(sql`
     select count(*) filter(where e.status='active')::int active, coalesce(sum(s.failed),0)::int failed,coalesce(sum(s.delivered),0)::int delivered,
     count(*) filter(where s.failed>0 or m.incident is not null)::int issues from webhook_endpoints e
     left join webhook_monitor m on m.endpoint_id=e.id
     left join lateral (select count(*) filter(where d.status='delivered') delivered,count(*) filter(where d.status='failed') failed
       from webhook_deliveries d where d.business_id=e.business_id and d.endpoint_id=e.id and d.created_at>=now()-interval '24 hours' and d.payload->>'test' is distinct from 'true') s on true
     where e.business_id=${businessId} and e.status<>'archived' and ${owner?sql`true`:sql`(e.integration_id in (${assignedSites(businessId,userId)}) or (e.integration_id is null and e.location_id in(select location_id from user_location_assignments where business_id=${businessId} and user_id=${userId})))`}`)).rows[0]:undefined,
    webhookAccess:["view","history","create","edit","test","replay","rotate","archive","audit"].filter(p=>has("webhooks."+p)),
    webhookSites:has("webhooks.view")?(await db.execute<{id:number;name:string}>(sql`SELECT id,name FROM integrations WHERE business_id=${businessId} AND status='connected' AND ${owner?sql`true`:sql`id in (${assignedSites(businessId,userId)})`}`)).rows:[],
    sharedKeys: owner,
    canReview,
    blocked: {
      mode: reason("settings.edit"),
      woo:
        reason("integrations.manage", "woocommerceIntegration", quotas.woo) ??
        (online && !sources.length ? "location" : null),
      sync:
        reason("integrations.manage", "woocommerceIntegration") ??
        (integrationPaused("EXPORTS", businessId) ? "paused" : null),
      keys:
        reason("storefront.manage", "storefrontApi") ??
        (integrationPaused("KEYS", businessId) ? "paused" : null),
      hosted: reason("storefront.manage", "hostedStorefront", quotas.hosted),
      webhooks: reason("webhooks.view", "advancedWebhooks", quotas.webhooks),
    },
  };
}

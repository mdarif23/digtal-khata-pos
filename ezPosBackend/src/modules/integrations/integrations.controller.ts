import { assertFeature, getEntitlements } from "../../services/entitlements.js";
import { integrationPaused } from "../../config/integrationStops.js";
import { listAccessibleLocationIds } from "../locations/locations.service.js";
import { recordAudit } from "../../services/audit.js";
import type { NextFunction } from "express";
import type { Request, Response } from "express";
import { assignedSites } from "../businesses/channelScope.js";
import { desc, eq, and, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { integrationSyncLogs } from "../../db/schema/integrationSync.js";
import { integrations } from "../../db/schema/integrations.js";
import {
  clientFor,
  connectWoocommerceStore,
  disconnectIntegration,
  pushProducts,
  pushStockLevels,
  processOrderWebhook,
  processSyncJobs,
  processOrderWebhookByToken,
} from "./integrations.service.js";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";

export async function checkStore(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const business = getBusinessId(req),
    site = Number(req.params.integrationId);
  if (!Number.isSafeInteger(site) || site <= 0)
    return res.status(400).json({ success: false, message: "Invalid store." });
  try {
    const [row] = await db
      .select({
        ids: integrations.hookIds,
        token: integrations.webhookToken,
        verified: integrations.verifiedAt,
      })
      .from(integrations)
      .where(
        and(
          eq(integrations.id, site),
          eq(integrations.businessId, business),
          eq(integrations.platform, "woocommerce"),
          eq(integrations.status, "connected"),
        ),
      );
    if (!row)
      return res.status(404).json({ success: false, message: "Select a connected WooCommerce store." });
    const client = await clientFor(site, "order");
    const callback =
      (process.env.BACKEND_URL?.trim() || "http://localhost:3000") +
      "/api/integrations/woocommerce/webhook/" +
      row.token;
    const checks = await Promise.all(
      ["orders", "products", "order.created", "order.updated"].map(async (key, index) => {
        let ok = false;
        try {
          if (index < 2)
            ok = Array.isArray(await client.request("GET", "/" + key + "?per_page=1&_fields=id"));
          else {
            const id = row.ids[index - 2];
            if (id && row.token) {
              const hook = await client.request<{
                id: number;
                topic: string;
                status: string;
                delivery_url: string;
              }>("GET", "/webhooks/" + id);
              ok =
                hook.id === id &&
                hook.status === "active" &&
                hook.topic === key &&
                hook.delivery_url === callback;
            }
          }
        } catch {
          /* Never surface store responses or callback secrets. */
        }
        return { key, ok };
      }),
    );
    checks.push({ key: "signature", ok: !!row.verified });
    return res.json({ success: true, data: { checks, checkedAt: new Date().toISOString() } });
  } catch (err) {
    sendSafeError(res, err, "Unable to check this store.");
  }
}

const connectSchema = z.object({
  name: z.string().trim().min(2, "Enter a store name").max(120),
  storeUrl: z.string().trim().url("Enter the full store URL (https://…)").max(255),
  consumerKey: z.string().trim().min(10, "Enter the consumer key").max(255),
  consumerSecret: z.string().trim().min(10, "Enter the consumer secret").max(255),
  locationId: z.number().int().positive().nullish(),
});

async function assigned(req: Request) {
  return listAccessibleLocationIds(getBusinessId(req), req.user!.id, false);
}

export async function requireStoreAccess(req: Request, res: Response, next: NextFunction) {
  if (req.membership?.permissions.includes("*")) return next();
  try {
    const integrationId = Number(req.params.integrationId);
    const ids = await assigned(req);
    if (ids.length && Number.isSafeInteger(integrationId)) {
      const [owned] = await db
        .select({ id: integrations.id })
        .from(integrations)
        .where(
          and(
            eq(integrations.id, integrationId),
            eq(integrations.businessId, getBusinessId(req)),
            sql`integrations.id IN (${assignedSites(getBusinessId(req), req.user!.id)})`,
          ),
        );
      if (owned) return next();
    }
    return res
      .status(403)
      .json({ success: false, message: "Ask an owner to assign this store location." });
  } catch (err) {
    return sendSafeError(res, err, "Could not verify location access.");
  }
}

async function audit(req: Request, action: string, id: number) {
  await recordAudit({
    businessId: getBusinessId(req),
    actorUserId: req.user!.id,
    action: "integration." + action,
    entityType: "integration",
    entityId: id,
  });
}

export async function connectStore(req: Request, res: Response) {
  const parsed = connectSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: parsed.error.issues[0]?.message ?? "Invalid connection data.",
    });
  }
  try {
    if (
      !req.membership?.permissions.includes("*") &&
      (!parsed.data.locationId || !(await assigned(req)).includes(parsed.data.locationId))
    ) {
      return res.status(403).json({ success: false, message: "Select a location assigned to you." });
    }
    const result = await connectWoocommerceStore(getBusinessId(req), parsed.data);
    await audit(req, "connected", result.integrationId);
    res.status(201).json({
      success: true,
      message: "Store connected. Product export requires manual approval. Customer sharing is off.",
      data: result,
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to connect the store right now.");
  }
}

export async function listIntegrations(req: Request, res: Response) {
  try {
    const rows = await db
      .select({
        id: integrations.id,
        platform: integrations.platform,
        name: integrations.name,
        storeUrl: integrations.storeUrl,
        locationId: integrations.locationId,
        status: integrations.status,
        trend: sql`(SELECT jsonb_agg(jsonb_build_object('day',d::date,'ok',coalesce(ok,0),'failed',coalesce(failed,0)) ORDER BY d)
          FROM generate_series((now() AT TIME ZONE 'Asia/Dhaka')::date - 6,
            ((now() AT TIME ZONE 'Asia/Dhaka')::date)::timestamp, interval '1 day') d
          LEFT JOIN (SELECT (l.created_at AT TIME ZONE 'Asia/Dhaka')::date AS calendar_day,
              count(*) FILTER (WHERE l.status='success') AS ok, count(*) FILTER (WHERE l.status='error') AS failed
            FROM integration_sync_logs l WHERE l.integration_id=integrations.id AND l.business_id=integrations.business_id
              AND l.created_at >= (((now() AT TIME ZONE 'Asia/Dhaka')::date - 6)::timestamp AT TIME ZONE 'Asia/Dhaka')
              AND l.created_at <= now()
            GROUP BY 1) daily ON daily.calendar_day=d::date)`,
        incidents: sql`(SELECT coalesce(jsonb_agg(recent ORDER BY recent.id DESC),'[]'::jsonb)
          FROM (SELECT l.id,l.job_type AS kind,l.created_at AS at
            FROM integration_sync_logs l WHERE l.integration_id=integrations.id AND l.business_id=integrations.business_id
              AND l.status='error' AND l.created_at>=now()-interval '7 days'
            ORDER BY l.id DESC LIMIT 8) recent)`,
        operations: sql`(SELECT jsonb_build_object(
          'queued',count(*) FILTER (WHERE j.status='queued'),
          'running',count(*) FILTER (WHERE j.status='running'),
          'failed',count(*) FILTER (WHERE j.status='dead'),
          'delayed',count(*) FILTER (WHERE
            (j.status='queued' AND j.next_attempt_at<now()-interval '10 minutes') OR
            (j.status='running' AND coalesce(j.lease_until,j.updated_at+interval '5 minutes')<now())),
          'orders',(SELECT count(*) FROM channel_remote_orders o
            WHERE o.integration_id=integrations.id AND o.status<>'linked'))
          FROM integration_sync_jobs j
          WHERE j.business_id=integrations.business_id AND j.integration_id=integrations.id
          AND (j.status IN ('queued','running') OR (j.status='dead' AND j.updated_at>=now()-interval '24 hours')))`,
        changes: req.membership?.permissions.some(p=>p==="*"||p==="audit.view")
          ? sql`(SELECT coalesce(jsonb_agg(recent ORDER BY recent.id DESC),'[]'::jsonb)
              FROM (SELECT a.id,a.action,a.actor_user_id AS actor,a.created_at AS at FROM audit_log a
               WHERE a.business_id=integrations.business_id AND a.entity_type='integration'
               AND a.entity_id=integrations.id AND a.action LIKE 'integration.%'
               ORDER BY a.id DESC LIMIT 6) AS recent)`
          : sql`NULL`,
        nightly: sql`(SELECT jsonb_build_object('day',r.business_day,'status',r.status,'summary',r.summary,
            'currentCycle',r.business_day=((now() AT TIME ZONE 'Asia/Dhaka')-interval '2 hours')::date
              AND (integrations.verified_at IS NULL OR r.started_at>=integrations.verified_at))
          FROM channel_reconciliation_runs r WHERE r.integration_id=integrations.id ORDER BY r.business_day DESC LIMIT 1)`,
        deliveryVerified: sql<boolean>`cardinality(integrations.hook_ids)=2 AND integrations.verified_at IS NOT NULL`,
        verificationPending: sql<boolean>`cardinality(integrations.hook_ids)>0 AND integrations.verified_at IS NULL`,
        lastSyncAt: integrations.lastSyncAt,
        lastProblem: sql<string | null>`(SELECT job_type FROM integration_sync_logs l
          WHERE l.integration_id=integrations.id AND l.status='error'
          AND NOT EXISTS (SELECT 1 FROM integration_sync_logs newer WHERE newer.integration_id=l.integration_id
            AND newer.job_type=l.job_type AND newer.status='success' AND newer.id>l.id)
          ORDER BY l.id DESC LIMIT 1)`,
        createdAt: integrations.createdAt,
      })
      .from(integrations)
      .where(
        and(
          eq(integrations.businessId, getBusinessId(req)),
          req.membership?.permissions.includes("*")
            ? undefined
            : sql`integrations.id IN (${assignedSites(getBusinessId(req), req.user!.id)})`,
        ),
      )
      .orderBy(desc(integrations.id));
    res.set("Cache-Control", "no-store").status(200).json({ success: true, data: rows });
  } catch (err) {
    sendSafeError(res, err, "Unable to load integrations right now.");
  }
}

export async function disconnectStore(req: Request, res: Response) {
  const integrationId = Number(req.params.integrationId);
  if (!Number.isInteger(integrationId) || integrationId <= 0) {
    return res.status(400).json({ success: false, message: "A valid integration ID is required." });
  }
  try {
    await disconnectIntegration(getBusinessId(req), integrationId);
    await audit(req, "disconnected", integrationId);
    res.status(200).json({ success: true, message: "Store disconnected. History preserved." });
  } catch (err) {
    sendSafeError(res, err, "Unable to disconnect the store right now.");
  }
}

export async function syncProducts(req: Request, res: Response) {
  const integrationId = Number(req.params.integrationId);
  if (!Number.isInteger(integrationId) || integrationId <= 0) {
    return res.status(400).json({ success: false, message: "A valid integration ID is required." });
  }
  try {
    // Verify ownership before any external call.
    const [owned] = await db
      .select({ id: integrations.id })
      .from(integrations)
      .where(and(eq(integrations.id, integrationId), eq(integrations.businessId, getBusinessId(req))));
    if (!owned) {
      return res.status(404).json({ success: false, message: "Integration not found." });
    }
    await assertFeature(await getEntitlements(getBusinessId(req)), "woocommerceIntegration");
    if (integrationPaused("EXPORTS", getBusinessId(req)))
      return res.status(409).json({ success: false, message: "Exports are currently paused." });
    await audit(req, "products_requested", integrationId);
    const pushed = await pushProducts(integrationId, { updateMappedPrices: true });
    res.status(200).json({
      success: true,
      message: `Product synchronization published ${pushed} product or price record(s).`,
      data: { pushed },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to synchronize products right now.");
  }
}

export async function syncStock(req: Request, res: Response) {
  const integrationId = Number(req.params.integrationId);
  if (!Number.isInteger(integrationId) || integrationId <= 0) {
    return res.status(400).json({ success: false, message: "A valid integration ID is required." });
  }
  try {
    const [owned] = await db
      .select({ id: integrations.id })
      .from(integrations)
      .where(and(eq(integrations.id, integrationId), eq(integrations.businessId, getBusinessId(req))));
    if (!owned) {
      return res.status(404).json({ success: false, message: "Integration not found." });
    }
    await assertFeature(await getEntitlements(getBusinessId(req)), "woocommerceIntegration");
    if (integrationPaused("EXPORTS", getBusinessId(req)))
      return res.status(409).json({ success: false, message: "Exports are currently paused." });
    await audit(req, "stock_requested", integrationId);
    const pushed = await pushStockLevels(integrationId);
    res.status(200).json({
      success: true,
      message: `Stock levels pushed for ${pushed} mapped variant(s).`,
      data: { pushed },
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to push stock levels right now.");
  }
}

export async function getSyncLogs(req: Request, res: Response) {
  const integrationId = Number(req.params.integrationId);
  if (!Number.isInteger(integrationId) || integrationId <= 0) {
    return res.status(400).json({ success: false, message: "A valid integration ID is required." });
  }
  try {
    const logs = await db
      .select({
        id: integrationSyncLogs.id,
        jobType: integrationSyncLogs.jobType,
        direction: integrationSyncLogs.direction,
        entityType: integrationSyncLogs.entityType,
        entityId: integrationSyncLogs.entityId,
        status: integrationSyncLogs.status,
        message: integrationSyncLogs.message,
        createdAt: integrationSyncLogs.createdAt,
      })
      .from(integrationSyncLogs)
      .where(
        and(
          eq(integrationSyncLogs.integrationId, integrationId),
          eq(integrationSyncLogs.businessId, getBusinessId(req)),
        ),
      )
      .orderBy(desc(integrationSyncLogs.id))
      .limit(100);
    res.status(200).json({ success: true, data: logs });
  } catch (err) {
    sendSafeError(res, err, "Unable to load sync logs right now.");
  }
}

/**
 * WooCommerce webhook delivery (order.created/updated). Public by design:
 * authenticity comes from the HMAC-SHA256 signature over the raw body with
 * the per-integration webhook secret, and replay protection from the order
 * mapping. Never returns internals to the caller.
 */
export async function woocommerceWebhook(req: Request, res: Response) {
  const token = String(req.params.token ?? "");
  try {
    // Raw body was captured by the route-level json verifier (signature is
    // computed over the exact bytes WooCommerce sent).
    const rawBody = (req as Request & { __rawBody?: string }).__rawBody ?? "";
    const signature = String(req.headers["x-wc-webhook-signature"] ?? "");
    const outcome = await processOrderWebhookByToken(token, rawBody, signature);
    if (outcome.action === "ignored" && /signature|unknown/i.test(outcome.message ?? "")) {
      return res.status(401).json({ success: false, message: "Rejected." });
    }
    res.status(outcome.action === "failed" ? 503 : 200).json({ success: outcome.action !== "failed" });
  } catch (err) {
    console.error("WooCommerce webhook processing failed.");
    res.status(503).json({ success: false });
  }
}

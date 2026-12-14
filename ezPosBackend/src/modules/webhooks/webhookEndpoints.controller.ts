import { randomUUID } from "node:crypto";
import { encryptSecret } from "../../utils/encryption.js";
import { webhookScope } from "./webhookAccess.js";
import { lockOnlineAccess } from "../businesses/channelAccess.js";
import { db } from "../../db/schema/index.js";
import { sql } from "drizzle-orm";
import { recordAudit } from "../../services/audit.js";
import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import {
  assertFeature,
  assertWithinWebhookLimit,
  countWebhookEndpoints,
  getEntitlements,
} from "../../services/entitlements.js";
import {
  WEBHOOK_EVENTS,
  createEndpoint,
  deleteEndpoint,
  listDeliveries,
  listEndpoints,
  sendTestEvent,
  type WebhookEvent,
} from "./webhookDelivery.service.js";

import { scopeFor } from "./catalog.js";
const createSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(300).optional(),
  environment: z.enum(["test", "live"]).optional(),
  url: z
    .string()
    .trim()
    .url("Enter a valid HTTPS endpoint URL")
    .max(500)
    .refine(
      (value) =>
        value.startsWith("https://") ||
        value.startsWith("http://localhost") ||
        value.startsWith("http://127.0.0.1"),
      {
        message: "Use HTTPS (or localhost for development).",
      },
    ),
  integrationId: z.number().int().positive().max(2147483647).optional(),
  locationId: z.number().int().positive().max(2147483647).optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Select at least one event"),
});

export async function createWebhookEndpoint(req: Request, res: Response) {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: parsed.error.issues[0]?.message ?? "Invalid webhook data.",
    });
  }
  try {
    const businessId = getBusinessId(req);
    const entitlements = await getEntitlements(businessId);
    await assertFeature(entitlements, "advancedWebhooks");
    assertWithinWebhookLimit(entitlements, await countWebhookEndpoints(businessId));
    if (
      parsed.data.events.some((event) => event.startsWith("customer.")) &&
      !req.membership?.permissions.includes("*")
    )
      return res
        .status(403)
        .json({ success: false, message: "Only the owner can subscribe to customer events." });
    const created = await createEndpoint(businessId, {
      ...parsed.data,
      events: [...new Set(parsed.data.events)] as WebhookEvent[],
    });
    await recordAudit({
      businessId,
      actorUserId: req.user!.id,
      action: "webhook.created",
      entityType: "webhook",
      entityId: created.id,
    });
    res.set("Cache-Control", "no-store").status(201).json({
      success: true,
      message: "Webhook endpoint created. The signing secret is shown once — store it securely.",
      data: created,
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to create the webhook endpoint right now.");
  }
}

export async function getWebhookEndpoints(req: Request, res: Response) {
  try {
    res.status(200).json({
      success: true,
      data: (await listEndpoints(getBusinessId(req), webhookScope(req), req.query.archived === "1")).map(
        (endpoint) => {
          // Legacy destinations can contain credentials. Never echo them in the portal.
          try {
            const url = new URL(endpoint.url);
            url.username = "";
            url.password = "";
            url.search = "";
            url.hash = "";
            return { ...endpoint, url: url.toString() };
          } catch {
            return { ...endpoint, url: "Invalid destination" };
          }
        },
      ),
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load webhook endpoints right now.");
  }
}

export async function removeWebhookEndpoint(req: Request, res: Response) {
  const endpointId = Number(req.params.endpointId);
  if (!Number.isInteger(endpointId) || endpointId <= 0) {
    return res.status(400).json({ success: false, message: "A valid endpoint ID is required." });
  }
  try {
    await deleteEndpoint(getBusinessId(req), endpointId);
    await recordAudit({
      businessId: getBusinessId(req),
      actorUserId: req.user!.id,
      action: "webhook.removed",
      entityType: "webhook",
      entityId: endpointId,
    });
    res.status(200).json({
      success: true,
      message: "Webhook endpoint removed. Delivery history is preserved.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to remove the webhook endpoint right now.");
  }
}

export async function getWebhookDeliveries(req: Request, res: Response) {
  const endpointId = Number(req.params.endpointId);
  if (!Number.isInteger(endpointId) || endpointId <= 0) {
    return res.status(400).json({ success: false, message: "A valid endpoint ID is required." });
  }
  try {
    const parsed = z
      .object({
        event: z.string().max(100),
        eventId: z.string().max(128),
        orderId: z.string().regex(/^\d+$/),
        status: z.enum(["pending", "failed", "delivered", "cancelled"]),
        http: z.string().regex(/^\d{3}$/),
        mode: z.enum(["live", "test"]),
        from: z.string().datetime(),
        to: z.string().datetime(),
        before: z.string().regex(/^\d{1,10}$/),
      })
      .partial()
      .safeParse(req.query);
    if (!parsed.success)
      return res.status(400).json({ success: false, message: "Check delivery filters." });
    res.status(200).json({
      success: true,
      data: await listDeliveries(
        getBusinessId(req),
        endpointId,
        Number(parsed.data.before) || 2147483647,
        parsed.data,
      ),
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to load deliveries right now.");
  }
}

export async function testWebhookEndpoint(req: Request, res: Response) {
  const endpointId = Number(req.params.endpointId);
  if (!Number.isInteger(endpointId) || endpointId <= 0) {
    return res.status(400).json({ success: false, message: "A valid endpoint ID is required." });
  }
  try {
    const data = await sendTestEvent(getBusinessId(req), endpointId, req.body?.event);
    await recordAudit({
      businessId: getBusinessId(req),
      actorUserId: req.user!.id,
      action: "webhook.test",
      entityType: "webhook",
      entityId: endpointId,
    });
    res.status(200).json({
      success: true,
      data,
      message: "Test event queued. Check the delivery history in a moment.",
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to send the test event right now.");
  }
}

export async function getPerformance(req: Request, res: Response) {
  const business = getBusinessId(req),
    endpoint = Number(req.params.endpointId);
  const range = z
    .object({ from: z.string().datetime(), to: z.string().datetime() })
    .safeParse(req.query);
  if (
    !range.success ||
    Date.parse(range.data.from) >= Date.parse(range.data.to) ||
    Date.parse(range.data.to) - Date.parse(range.data.from) > 366 * 86400000
  )
    return res.status(400).json({ success: false, message: "Choose a valid range up to a year." });
  const { from, to } = range.data;
  try {
    const data = (
      await db.execute(sql`with live as (select * from webhook_deliveries where business_id=${business} and endpoint_id=${endpoint} and created_at>=${from} and created_at<${to} and payload->>'test' is distinct from 'true'),
 attempts as (select a.* from webhook_delivery_attempts a join live l on l.id=a.delivery_id where a.business_id=${business} and a.finished_at is not null)
 select count(*)::int as total,count(*) filter(where status='failed')::int as failed,count(*) filter(where status='delivered')::int as delivered,
 count(*) filter(where attempts>1 or replay_count>0)::int as retries,
 (select round(avg(duration_ms))::int from attempts) as average,(select round(percentile_cont(.95) within group(order by duration_ms))::int from attempts) as p95,
 (select round(100.0*count(*) filter(where http_status between 200 and 299)/nullif(count(*),0),1)::float from attempts) as availability,
 (select json_object_agg(event,n) from (select event,count(*) n from live group by event) s) as volume,
 (select coalesce(max(greatest(0,extract(epoch from now()-next_attempt_at)))::int,0) from live where status='pending') as delay,
 exists(select 1 from webhook_worker_status where worker='outbound' and heartbeat>now()-interval '2 minutes') as worker,
 (select to_jsonb(m) from webhook_monitor m where m.endpoint_id=${endpoint}) as monitor
 from live`)
    ).rows;
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load performance.");
  }
}
export async function getActivity(req: Request, res: Response) {
  const business = getBusinessId(req),
    endpoint = Number(req.params.endpointId);
  try {
    const data = (
      await db.execute(
        sql`select a.action,a.actor_user_id as actor,a.entity_id as target,a.created_at as time from audit_log a where a.business_id=${business} and action like 'webhook.%' and ((entity_type='webhook' and entity_id=${endpoint}) or (entity_type='delivery' and exists(select 1 from webhook_deliveries d where d.business_id=a.business_id and d.id=a.entity_id and d.endpoint_id=${endpoint}))) order by a.id desc limit 100`,
      )
    ).rows;
    res.json({ success: true, data });
  } catch (err) {
    sendSafeError(res, err, "Unable to load activity.");
  }
}
export async function saveMonitor(req: Request, res: Response) {
  const businessId = getBusinessId(req),
    endpoint = Number(req.params.endpointId);
  if (!req.membership?.permissions.includes("*"))
    return res.status(403).json({ success: false, message: "Owner access required." });
  const parsed = z
    .object({
      threshold: z.number().int().min(2).max(100),
      email: z.boolean(),
      digest: z.enum(["off", "daily", "weekly"]),
    })
    .safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ success: false, message: "Choose 2 to 100 failures." });
  const { threshold, email, digest } = parsed.data;
  try {
    await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, businessId, "advancedWebhooks");
      await tx.execute(
        sql`insert into webhook_monitor(endpoint_id,threshold,email,digest,next_report) select id,${threshold},${email},${digest},now()+make_interval(days=>${digest === "weekly" ? 7 : 1}) from webhook_endpoints where id=${endpoint} and status<>'archived' on conflict(endpoint_id) do update set threshold=excluded.threshold,email=excluded.email,digest=excluded.digest,next_report=excluded.next_report`,
      );
    });
    await recordAudit({
      businessId,
      actorUserId: req.user!.id,
      action: "webhook.monitor",
      entityType: "webhook",
      entityId: endpoint,
    });
    res.json({ success: true, message: "Alert preferences saved." });
  } catch (err) {
    sendSafeError(res, err, "Unable to save alerts.");
  }
}

export async function rotateKey(req: Request, res: Response) {
  const parsed = z
    .object({
      action: z.enum(["stage", "promote", "revoke", "discard", "retire"]),
      revision: z.number().int().positive(),
      hours: z.number().int().min(0).max(72).default(24),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check key settings." });
  const { action, revision, hours } = parsed.data,
    businessId = getBusinessId(req),
    id = Number(req.params.endpointId);
  if (action === "revoke" && !req.membership?.permissions.includes("*"))
    return res.status(403).json({ success: false, message: "Owner access required." });
  try {
    const secret =
      action === "stage" || action === "revoke"
        ? "ezpos_whsec_" + randomUUID().replaceAll("-", "")
        : undefined;
    const key = secret ? JSON.stringify(encryptSecret(secret)) : null;
    const changed = await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, businessId, "advancedWebhooks");
      const change = {
        stage: sql`staged_key=${key}::jsonb,staged_at=now(),staged_verified=null`,
        discard: sql`staged_key=null,staged_at=null,staged_verified=null`,
        promote: sql`retired_key=case when ${hours}>0 then "secretEncrypted" end,retire_at=now()+make_interval(hours=>${hours}),"secretEncrypted"=staged_key,staged_key=null,staged_at=null,staged_verified=null,key_version=key_version+1`,
        retire: sql`retired_key=null,retire_at=null`,
        revoke: sql`retired_key=null,retire_at=null,staged_key=null,staged_verified=null,verified_at=null,verify_required=true,status='verifying',key_version=key_version+1,"secretEncrypted"=${key}::jsonb`,
      }[action];
      const valid = {
        stage: sql`staged_key is null and (retire_at is null or retire_at<=now()) and status='active'`,
        discard: sql`staged_key is not null`,
        promote: sql`staged_key is not null and staged_verified is not null and status='active'`,
        retire: sql`retired_key is not null`,
        revoke: sql`true`,
      }[action];
      const done = await tx.execute(
        sql`update webhook_endpoints set ${change},revision=revision+1 where id=${id} and business_id=${businessId} and revision=${revision} and status<>'archived' and ${valid} returning id`,
      );
      if (done.rowCount && action === "revoke")
        await tx.execute(
          sql`update webhook_deliveries set status='cancelled',lease_id=null,lease_until=null where endpoint_id=${id} and status='pending'`,
        );
      return done.rowCount;
    });
    if (!changed)
      return res.status(409).json({ success: false, message: "Refresh and check key verification." });
    await recordAudit({
      businessId,
      actorUserId: req.user!.id,
      action: "webhook.key." + action,
      entityType: "webhook",
      entityId: id,
    });
    res.json({ success: true, data: { id, secret }, message: "Key settings updated." });
  } catch (err) {
    sendSafeError(res, err, "Unable to update signing key.");
  }
}
export async function manageEndpoint(req: Request, res: Response) {
  const businessId = getBusinessId(req),
    id = Number(req.params.endpointId);
  const parsed = createSchema
    .pick({ name: true, description: true, events: true })
    .partial()
    .extend({ action: z.enum(["pause", "activate", "edit"]), revision: z.number().int().positive() })
    .strict()
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Review the settings." });
  const { name, description, events, action, revision } = parsed.data;
  try {
    const changed = await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, businessId, "advancedWebhooks");
      const [e] = (
        await tx.execute(
          sql`select * from webhook_endpoints where business_id=${businessId} and id=${id} and revision=${revision} and status<>'archived' for update`,
        )
      ).rows;
      if (!e) return false;
      if (action === "activate") {
        if (!e.verified_at || e.status !== "verifying") return false;
        await tx.execute(
          sql`update webhook_endpoints set verify_required=false,status='active',revision=revision+1 where id=${id}`,
        );
      } else if (action === "pause") {
        if (e.status !== "active") return false;
        await tx.execute(
          sql`update webhook_endpoints set status='paused',revision=revision+1 where id=${id}`,
        );
        await tx.execute(
          sql`update webhook_deliveries set status='cancelled',lease_id=null,lease_until=null where endpoint_id=${id} and status='pending'`,
        );
      } else {
        if (
          !name ||
          !events?.length ||
          events.some(
            (k) =>
              ((e.integration_id || e.location_id) && scopeFor(k) === "business") ||
              (k.startsWith("customer.") && !req.membership?.permissions.includes("*")),
          )
        )
          return false;
        await tx.execute(
          sql`update webhook_endpoints set name=${name},description=${description ?? ""},events=ARRAY[${sql.join(
            [...new Set(events)].map((k) => sql`${k}`),
            sql`,`,
          )}]::text[],revision=revision+1,verified_at=case when verify_required then null else verified_at end where id=${id}`,
        );
        await tx.execute(
          sql`update webhook_deliveries set status='cancelled',lease_id=null,lease_until=null where endpoint_id=${id} and status='pending' and not (event in (${sql.join(
            events.map((k) => sql`${k}`),
            sql`,`,
          )}))`,
        );
      }
      return true;
    });
    if (!changed)
      return res
        .status(409)
        .json({
          success: false,
          message: "Refresh settings, check scope and complete verification first.",
        });
    await recordAudit({
      businessId,
      actorUserId: req.user!.id,
      action: "webhook." + action,
      entityType: "webhook",
      entityId: id,
    });
    res.json({ success: true, message: "Endpoint updated." });
  } catch (err) {
    sendSafeError(res, err, "Unable to update endpoint.");
  }
}

export async function resumeEndpoint(req: Request, res: Response) {
  const id = Number(req.params.endpointId);
  const businessId = getBusinessId(req);
  if (!Number.isSafeInteger(id) || id < 1)
    return res.status(400).json({ success: false, message: "Invalid endpoint." });
  try {
    const result = await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, businessId, "advancedWebhooks");
      return tx.execute(sql`UPDATE webhook_endpoints SET status=case when verify_required then 'verifying' else 'active' end, revision=revision+1, verified_at=case when verify_required then null else verified_at end
      WHERE id=${id} AND business_id=${businessId} AND status='paused'
      RETURNING id`);
    });
    if (!result.rowCount)
      return res.status(409).json({ success: false, message: "Check the endpoint and online mode." });
    await recordAudit({
      businessId,
      actorUserId: req.user!.id,
      action: "webhook.resumed",
      entityType: "webhook",
      entityId: id,
    });
    res.json({ success: true, message: "Webhook resumed." });
  } catch (err) {
    sendSafeError(res, err, "Unable to resume this endpoint.");
  }
}

export async function deliveryDetail(req: Request, res: Response) {
  const id = Number(req.params.deliveryId),
    b = getBusinessId(req),
    e = Number(req.params.endpointId);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647)
    return res.status(400).json({ success: false, message: "Invalid delivery." });
  try {
    const rows = (
      await db.execute(sql`select d.id,d.event,d.event_id as "eventId",d.endpoint_revision as revision,d.payload#>>'{__event,site}' as site,d.payload#>>'{__event,version}' as "resourceVersion",
 (select jsonb_object_agg(key,value) from jsonb_each(d.payload) where key in ('orderId','productId','locationId','customerId','amount','total','variantId','available','integrationId','test','paymentId','transferId','refundId','shipmentId','exchangeId','fulfillmentId','price') and jsonb_typeof(value) in ('number','boolean')) as payload,
 (select json_agg(json_build_object('attempt',a.attempt,'id',a.id,'replay',a.replay,'started',a.started_at,'duration',a.duration_ms,'outcome',a.outcome,'http',a.http_status) order by a.started_at) from webhook_delivery_attempts a where a.delivery_id=d.id and a.business_id=d.business_id) as attempts
 from webhook_deliveries d where d.id=${id} and business_id=${b} and endpoint_id=${e}`)
    ).rows;
    if (!rows.length) return res.status(404).json({ success: false, message: "Delivery unavailable." });
    res.json({ success: true, data: rows });
  } catch (err) {
    sendSafeError(res, err, "Unable to load attempts.");
  }
}
export async function recoverDeliveries(req: Request, res: Response) {
  const parsed = z
    .object({
      action: z.enum(["replay", "cancel"]),
      items: z
        .array(
          z.object({
            id: z.number().int().positive().max(2147483647),
            replay: z.number().int().nonnegative(),
          }),
        )
        .min(1)
        .max(50),
    })
    .safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ success: false, message: "Choose up to 50 deliveries." });
  const { action, items } = parsed.data,
    businessId = getBusinessId(req),
    e = Number(req.params.endpointId);
  try {
    const result = await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, businessId, "advancedWebhooks");
      const selected =
        await tx.execute(sql`select d.id from webhook_deliveries d join webhook_endpoints e on e.id=d.endpoint_id where e.business_id=${businessId} and e.id=${e} and d.business_id=e.business_id and
 (d.id,d.replay_count) in (${sql.join(
   items.map((x) => sql`(${x.id}::integer,${x.replay}::integer)`),
   sql`,`,
 )})
 and (${action === "replay" ? sql`e.status in ('active','verifying') and (e.status='active' or d.payload->>'test'='true') and d.status='failed' and d.redacted_at is null and (d.event=any(e.events) or '*'=any(e.events))` : sql`d.status='pending' and d.lease_id is null`})
 order by d.id for update of d,e`);
      if (selected.rowCount !== items.length) return false;
      await tx.execute(sql`update webhook_deliveries set ${action === "cancel" ? sql`status='cancelled'` : sql`status='pending',attempts=0,next_attempt_at=now(),replay_count=replay_count+1,response_status=null,"lastError"=null`}
 where endpoint_id=${e} and business_id=${businessId} and id in (${sql.join(
   items.map((x) => sql`${x.id}`),
   sql`,`,
 )})`);
      return true;
    });
    if (!result)
      return res
        .status(409)
        .json({ success: false, message: "Selection changed or unavailable. Refresh and review." });
    for (const item of items)
      await recordAudit({
        businessId,
        actorUserId: req.user!.id,
        action: "webhook." + action,
        entityType: "delivery",
        entityId: item.id,
      });
    res.json({ success: true, message: action === "cancel" ? "Cancelled." : "Replay queued." });
  } catch (err) {
    sendSafeError(res, err, "Unable to recover deliveries.");
  }
}
export async function replayDelivery(req: Request, res: Response) {
  const id = Number(req.params.deliveryId),
    endpoint = Number(req.params.endpointId),
    business = getBusinessId(req);
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(endpoint))
    return res.status(400).json({ success: false, message: "Invalid delivery." });
  try {
    const result = await db.transaction(async (tx) => {
      await lockOnlineAccess(tx, business, "advancedWebhooks");
      return tx.execute(sql`UPDATE webhook_deliveries d SET status='pending',attempts=0,next_attempt_at=now(),
 lease_until=NULL,lease_id=NULL,replay_count=replay_count+1 WHERE d.id=${id} AND d.business_id=${business}
 AND d.endpoint_id=${endpoint} AND d.status='failed' AND d.redacted_at is null AND EXISTS(SELECT 1 FROM webhook_endpoints e WHERE
 e.business_id=d.business_id AND e.id=d.endpoint_id AND e.status='active' and (d.event=any(e.events) or '*'=any(e.events))) RETURNING id`);
    });
    if (!result.rowCount)
      return res
        .status(409)
        .json({ success: false, message: "Choose a failed delivery on an active endpoint." });
    await recordAudit({
      businessId: business,
      actorUserId: req.user!.id,
      action: "webhook.replay",
      entityType: "delivery",
      entityId: id,
    });
    res.json({ success: true, message: "Replay queued with the original delivery ID." });
  } catch (err) {
    sendSafeError(res, err, "Unable to replay the delivery.");
  }
}

import { destination, sendSigned } from "./webhookTransport.js";
import { lockOnlineAccess } from "../businesses/channelAccess.js";
import { businesses } from "../../db/schema/businesses.js";
import { computeSubscriptionState } from "../../utils/subscription.js";
import {
  planHasFeature,
  assertWithinWebhookLimit,
  getEntitlements,
} from "../../services/entitlements.js";
import { createHmac, randomUUID } from "node:crypto";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { webhookDeliveries, webhookEndpoints } from "../../db/schema/webhooks.js";
import { decryptSecret, encryptSecret } from "../../utils/encryption.js";

import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";

/**
 * Outbound webhook delivery (Phase 9.4). Events are queued per matching
 * endpoint and delivered asynchronously by the scheduler: HMAC-SHA256
 * signed (`X-Ezpos-Signature: sha256=<hex>` over the raw body), exponential
 * backoff, dead-letter after max attempts. Secrets are AES-encrypted at
 * rest — ezPos needs them to sign, so they are decryptable (unlike API
 * keys, which are hash-only).
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

import { catalog, legacyEvents, scopeFor, exampleData } from "./catalog.js";
import { getOnlineAvailability } from "../commerce/reservations.service.js";
export const WEBHOOK_EVENTS = catalog.map((row) => row[0]) as [
  (typeof catalog)[number][0],
  ...(typeof catalog)[number][0][],
];

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookPayload {
  event: WebhookEvent;
  businessId: number;
  data: Record<string, unknown>;
  timestamp: string;
}

/**
 * Transactional variant: the delivery rows commit atomically with the
 * business change that produced the event — no race between the order
 * committing and the delivery becoming visible to the sweep.
 */
export async function emitWebhookEventInTx(
  tx: Tx,
  businessId: number,
  event: WebhookEvent,
  data: Record<string, unknown>,
): Promise<void> {
  const endpoints = await tx
    .select({ id: webhookEndpoints.id, events: webhookEndpoints.events })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.businessId, businessId),
        eq(webhookEndpoints.status, "active"),
        eq(webhookEndpoints.environment, "live"),
        sql`(location_id IS NULL OR EXISTS(SELECT 1 FROM sales s WHERE s.business_id=${businessId} AND s.id=${typeof data.orderId === "number" ? data.orderId : null} AND s.location_id=webhook_endpoints.location_id))`,
        sql`(integration_id IS NULL OR EXISTS (SELECT 1 FROM sales s
          WHERE s.id=${typeof data.orderId === "number" ? data.orderId : null} AND s.business_id=${businessId}
          AND s.integration_id=webhook_endpoints.integration_id))`,
      ),
    );
  // Respect the endpoint's event subscription ("*" = everything).
  const matching = endpoints.filter(
    (endpoint) =>
      (endpoint.events.includes("*") && legacyEvents.includes(event)) || endpoint.events.includes(event),
  );
  if (matching.length === 0) return;
  // One event can fan out to multiple independently signed deliveries.
  const source =
    typeof data.orderId === "number"
      ? (
          await tx.execute<{ site: number | null; version: number | null }>(sql`
    SELECT s.integration_id AS site,(SELECT max(e.id) FROM sale_order_events e WHERE e.sale_id=s.id AND e.business_id=s.business_id) AS version
    FROM sales s WHERE s.business_id=${businessId} AND s.id=${data.orderId}`)
        ).rows[0]
      : undefined;
  const eventMeta = {
    id: "evt_" + randomUUID(),
    site: source?.site ?? null,
    version: source?.version ?? data.mediaRevision ?? null,
  };
  await tx.insert(webhookDeliveries).values(
    matching.map((endpoint) => ({
      businessId,
      endpointId: endpoint.id,
      event,
      payload: { ...data, __event: eventMeta },
    })),
  );
}

export async function emitWebhookEvent(
  businessId: number,
  event: WebhookEvent,
  data: Record<string, unknown>,
): Promise<void> {
  await db.transaction((tx) => emitWebhookEventInTx(tx, businessId, event, data));
}

// ---------------------------------------------------------------------------
// Portal management
// ---------------------------------------------------------------------------

export interface CreatedEndpoint {
  id: number;
  url: string;
  events: string[];
  /** Shown exactly once — ezPos keeps only the encrypted secret. */
  secret: string;
}

export async function createEndpoint(
  businessId: number,
  input: {
    name?: string | undefined;
    description?: string | undefined;
    environment?: string | undefined;
    locationId?: number | undefined;
    url: string;
    events: WebhookEvent[];
    integrationId?: number | undefined;
  },
): Promise<CreatedEndpoint> {
  if (
    (input.integrationId || input.locationId) &&
    (input.events.some((event) => scopeFor(event) === "business") ||
      (input.events as string[]).includes("*"))
  )
    throw new BadRequestError("Choose store events or switch to the entire business.");
  await destination(input.url, true);
  const secret = `ezpos_whsec_${randomUUID().replace(/-/g, "")}`;
  const [created] = await db.transaction(async (tx) => {
    const access = await lockOnlineAccess(tx, businessId, "advancedWebhooks");
    if (
      input.locationId &&
      (input.integrationId ||
        !(
          await tx.execute(
            sql`SELECT id FROM locations WHERE business_id=${businessId} AND id=${input.locationId} AND status='active'`,
          )
        ).rowCount)
    )
      throw new BadRequestError("Select one active branch or one connected site.");
    if (
      input.integrationId &&
      !(
        await tx.execute(
          sql`SELECT 1 FROM integrations WHERE id=${input.integrationId} AND business_id=${businessId} AND status='connected'`,
        )
      ).rowCount
    )
      throw new BadRequestError("Choose a connected site.");
    const [usage] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(webhookEndpoints)
      .where(
        and(eq(webhookEndpoints.businessId, businessId), sql`webhook_endpoints.status <> 'archived'`),
      );
    assertWithinWebhookLimit(access, usage?.n ?? 0);
    return tx
      .insert(webhookEndpoints)
      .values({
        businessId,
        name: input.name,
        description: input.description,
        environment: input.environment ?? "live",
        verifyRequired: true,
        status: "verifying",
        locationId: input.locationId ?? null,
        integrationId: input.integrationId ?? null,
        url: input.url,
        events: input.events,
        secretEncrypted: encryptSecret(secret),
      })
      .returning({ id: webhookEndpoints.id });
  });
  if (!created) throw new Error("Endpoint insert returned no row.");
  return {
    id: created.id,
    url: input.url,
    events: input.events,
    secret,
  };
}

export async function listEndpoints(businessId: number, scope = sql`true`, archived = false) {
  return db
    .select({
      id: webhookEndpoints.id,
      name: webhookEndpoints.name,
      description: webhookEndpoints.description,
      revision: webhookEndpoints.revision,
      staged: sql<boolean>`staged_key is not null`,
      ready: sql<boolean>`staged_verified is not null`,
      retireAt: sql<string | null>`retire_at`,
      incident: sql<
        string | null
      >`(select incident from webhook_monitor where endpoint_id=webhook_endpoints.id)`,
      environment: webhookEndpoints.environment,
      verifiedAt: webhookEndpoints.verifiedAt,
      keyVersion: webhookEndpoints.keyVersion,
      counts: sql<{
        delivered: number;
        pending: number;
        failed: number;
        last: string | null;
      }>`(select json_build_object(
        'delivered',count(*) filter(where d.status='delivered'),'pending',count(*) filter(where d.status='pending'),
        'failed',count(*) filter(where d.status='failed'),'last',max(d.delivered_at))
       from webhook_deliveries d where d.business_id=webhook_endpoints.business_id and d.endpoint_id=webhook_endpoints.id
       and d.created_at>=now()-interval '24 hours' and d.payload->>'test' is distinct from 'true')`,
      locationId: webhookEndpoints.locationId,
      url: webhookEndpoints.url,
      events: webhookEndpoints.events,
      integrationId: webhookEndpoints.integrationId,
      status: webhookEndpoints.status,
      createdAt: webhookEndpoints.createdAt,
    })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.businessId, businessId),
        scope,
        archived ? eq(webhookEndpoints.status, "archived") : sql`webhook_endpoints.status <> 'archived'`,
      ),
    )
    .orderBy(desc(webhookEndpoints.id));
}

export async function deleteEndpoint(businessId: number, endpointId: number): Promise<void> {
  const deleted = await db.transaction(async (tx) => {
    const rows =
      await tx.execute(sql`UPDATE webhook_endpoints SET status='archived',archived_at=now(),staged_key=null,retired_key=null,staged_verified=null,retire_at=null,"secretEncrypted"='{}'::jsonb
      WHERE id=${endpointId} AND business_id=${businessId} AND status<>'archived' RETURNING id`);
    if (rows.rowCount)
      await tx.execute(sql`UPDATE webhook_deliveries SET status='cancelled',lease_id=NULL,lease_until=NULL
      WHERE endpoint_id=${endpointId} AND business_id=${businessId} AND status='pending'`);
    return rows.rows;
  });
  if (deleted.length === 0) {
    throw new NotFoundError("Webhook endpoint not found.");
  }
}

export async function listDeliveries(
  businessId: number,
  endpointId: number,
  before = 2147483647,
  filter: Record<string, string | undefined> = {},
) {
  const [endpoint] = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.businessId, businessId)));
  if (!endpoint) throw new NotFoundError("Webhook endpoint not found.");
  return db
    .select({
      id: webhookDeliveries.id,
      event: webhookDeliveries.event,
      status: webhookDeliveries.status,
      attempts: webhookDeliveries.attempts,
      nextAttemptAt: webhookDeliveries.nextAttemptAt,
      deliveredAt: webhookDeliveries.deliveredAt,
      replayCount: webhookDeliveries.replayCount,
      eventId: sql<string>`event_id`,
      test: sql<boolean>`coalesce(payload->>'test'='true',false)`,
      redacted: sql<boolean>`redacted_at is not null`,
      sending: sql<boolean>`coalesce(lease_until>now(),false)`,
      duration: sql<
        number | null
      >`(select duration_ms from webhook_delivery_attempts a where a.business_id=webhook_deliveries.business_id and a.delivery_id=webhook_deliveries.id order by started_at desc limit 1)`,
      orderId: sql<string | null>`payload->>'orderId'`,
      responseStatus: webhookDeliveries.responseStatus,
      lastError: sql<
        string | null
      >`case when "lastError" in ('Verification response missing','Timed out') then "lastError" when "lastError" is not null then 'Check the response code and receiver.' end`,
      createdAt: webhookDeliveries.createdAt,
    })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.endpointId, endpointId),
        eq(webhookDeliveries.businessId, businessId),
        sql`id<${before}`,
        filter.event ? sql`event=${filter.event}` : undefined,
        filter.status ? sql`status=${filter.status}` : undefined,
        filter.eventId ? sql`event_id=${filter.eventId}` : undefined,
        filter.orderId ? sql`payload->>'orderId'=${filter.orderId}` : undefined,
        filter.http ? sql`response_status=${Number(filter.http)}` : undefined,
        filter.mode ? sql`coalesce(payload->>'test'='true',false)=${filter.mode === "test"}` : undefined,
        filter.from ? sql`created_at>=${filter.from}::timestamptz` : undefined,
        filter.to ? sql`created_at<${filter.to}::timestamptz` : undefined,
      ),
    )
    .orderBy(desc(webhookDeliveries.id))
    .limit(50);
}

/** Enqueues a test ping so the customer can verify delivery end to end. */
export async function sendTestEvent(businessId: number, endpointId: number, selected?: string) {
  return db.transaction(async (tx) => {
    await lockOnlineAccess(tx, businessId, "advancedWebhooks");
    const [endpoint] = await tx
      .select({
        id: webhookEndpoints.id,
        events: webhookEndpoints.events,
        site: webhookEndpoints.integrationId,
        status: webhookEndpoints.status,
      })
      .from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.businessId, businessId)))
      .for("update");
    if (!endpoint) throw new NotFoundError("Webhook endpoint not found.");
    if (!["active", "verifying"].includes(endpoint.status))
      throw new NotFoundError("Resume the endpoint before testing.");
    // Target the SPECIFIC endpoint — a test ping must not fan out to every
    // endpoint of the business.
    const event = selected ?? (endpoint.events.includes("*") ? "order.created" : endpoint.events[0]);
    if (
      !event ||
      !WEBHOOK_EVENTS.includes(event as WebhookEvent) ||
      (!endpoint.events.includes("*") && !endpoint.events.includes(event))
    )
      throw new BadRequestError("Select an event subscribed by this endpoint.");
    const [row] = await tx
      .insert(webhookDeliveries)
      .values({
        businessId,
        endpointId,
        event,
        payload: {
          test: true,
          ...exampleData(event),
          __event: { id: "evt_" + randomUUID(), site: endpoint.site, version: 1 },
        },
      })
      .returning({ id: webhookDeliveries.id });
    return { deliveryId: row!.id, event };
  });
}

// ---------------------------------------------------------------------------
// Delivery sweep
// ---------------------------------------------------------------------------

export async function processWebhookDeliveries(
  now?: Date,
): Promise<{ delivered: number; failed: number }> {
  // Use the same clock and precision as the queue defaults and leases.
  await db.execute(
    sql`INSERT INTO webhook_worker_status VALUES('outbound',clock_timestamp()) ON CONFLICT(worker) DO UPDATE SET heartbeat=excluded.heartbeat`,
  );
  const cutoff = now ?? sql`now()`;
  const due = await db
    .select({
      id: webhookDeliveries.id,
      businessId: webhookDeliveries.businessId,
      endpointId: webhookDeliveries.endpointId,
      event: webhookDeliveries.event,
      payload: webhookDeliveries.payload,
      origin: sql<
        string | null
      >`(select s.channel::text from sales s where s.business_id=webhook_deliveries.business_id and s.id=case when payload->>'orderId' ~ '^[0-9]{1,9}$' then (payload->>'orderId')::int end and payload->>'test' is distinct from 'true')`,
      occurred: webhookDeliveries.createdAt,
      replay: webhookDeliveries.replayCount,
      attempts: webhookDeliveries.attempts,
      maxAttempts: webhookDeliveries.maxAttempts,
    })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.status, "pending"),
        lte(webhookDeliveries.nextAttemptAt, cutoff),
        sql`(lease_until IS NULL OR lease_until<now())`,
      ),
    )
    .orderBy(
      sql`row_number() OVER(PARTITION BY endpoint_id ORDER BY next_attempt_at,id),next_attempt_at,id`,
    )
    .limit(100);

  let delivered = 0;
  let failed = 0;

  async function deliver(delivery: (typeof due)[number]) {
    const token = randomUUID();
    const slot = await db.execute(
      sql`insert into webhook_throttle values(${delivery.endpointId},date_trunc('second',now()),1) on conflict(endpoint_id) do update set bucket=excluded.bucket,used=case when webhook_throttle.bucket=excluded.bucket then webhook_throttle.used+1 else 1 end where webhook_throttle.bucket<>excluded.bucket or webhook_throttle.used<50 returning used`,
    );
    if (!slot.rowCount) {
      await db.execute(
        sql`update webhook_deliveries set next_attempt_at=greatest(next_attempt_at,now()+interval '1 second') where id=${delivery.id} and status='pending' and lease_id is null`,
      );
      return;
    }
    const [claimed] = await db
      .update(webhookDeliveries)
      .set({ leaseId: token, leaseUntil: sql`now()+interval '90 seconds'` })
      .where(
        and(
          eq(webhookDeliveries.id, delivery.id),
          eq(webhookDeliveries.status, "pending"),
          eq(webhookDeliveries.attempts, delivery.attempts),
          eq(webhookDeliveries.replayCount, delivery.replay),
          sql`(lease_until IS NULL OR lease_until<now())`,
          lte(webhookDeliveries.nextAttemptAt, cutoff),
        ),
      )
      .returning({ id: webhookDeliveries.id });
    if (!claimed) return;
    const owns = and(
      eq(webhookDeliveries.status, "pending"),
      eq(webhookDeliveries.id, delivery.id),
      eq(webhookDeliveries.leaseId, token),
    );
    const [endpoint] = await db
      .select({
        site: webhookEndpoints.integrationId,
        url: webhookEndpoints.url,
        secretEncrypted: webhookEndpoints.secretEncrypted,
        staged: sql<Parameters<typeof decryptSecret>[0] | null>`staged_key`,
        retired: sql<
          Parameters<typeof decryptSecret>[0] | null
        >`case when retire_at>now() then retired_key end`,
        keyVersion: webhookEndpoints.keyVersion,
        verify: webhookEndpoints.verifyRequired,
        revision: webhookEndpoints.revision,
        status: webhookEndpoints.status,
      })
      .from(webhookEndpoints)
      .innerJoin(businesses, eq(businesses.id, webhookEndpoints.businessId))
      .where(
        and(
          eq(webhookEndpoints.id, delivery.endpointId),
          eq(webhookEndpoints.businessId, delivery.businessId),
          eq(businesses.status, "active"),
          sql`(webhook_endpoints.integration_id IS NULL OR EXISTS (SELECT 1 FROM integrations i WHERE i.id=webhook_endpoints.integration_id AND i.status='connected'))`,
          sql`businesses.mode <> 'physical_only'`,
        ),
      );
    if (
      !endpoint ||
      (endpoint.status !== "active" &&
        !(endpoint.status === "verifying" && delivery.payload.test === true))
    ) {
      await db
        .update(webhookDeliveries)
        .set({
          status: "failed",
          leaseUntil: null,
          leaseId: null,
          lastError: "Endpoint removed or inactive.",
        })
        .where(owns);
      failed += 1;
      return;
    }

    const ent = await getEntitlements(delivery.businessId);
    if (
      !planHasFeature(ent, "advancedWebhooks") ||
      computeSubscriptionState(ent.subscription).accessMode !== "full"
    ) {
      await db
        .update(webhookDeliveries)
        .set({
          status: "failed",
          leaseUntil: null,
          leaseId: null,
          lastError: "Webhook access no longer active.",
        })
        .where(owns);
      failed++;
      return;
    }
    let secret: string;
    try {
      secret = decryptSecret(endpoint.secretEncrypted);
    } catch {
      await db
        .update(webhookDeliveries)
        .set({
          status: "failed",
          lastError: "Signing key unavailable. Review endpoint configuration.",
          leaseId: null,
          leaseUntil: null,
        })
        .where(owns);
      failed++;
      return;
    }
    const { __event, ...data } = delivery.payload;
    const meta = __event as { id: string; site: number | null; version: number | null } | undefined;
    const stockEvent = delivery.event === "inventory.updated" && !data.test;
    const site = endpoint.site;
    const stockAllowed = async () => {
      if (!stockEvent || site === null) return true;
      if (
        meta?.site !== site ||
        !Number.isSafeInteger(data.locationId) ||
        !Number.isSafeInteger(data.variantId)
      )
        return false;
      const result = await db.execute<{ allowed: boolean }>(sql`select webhook_site_stock_allowed(
        ${delivery.businessId},${site},${Number(data.locationId)},${Number(data.variantId)}) allowed`);
      return result.rows[0]?.allowed === true;
    };
    const cancelObsolete = async () => {
      await db
        .update(webhookDeliveries)
        .set({
          status: "cancelled",
          leaseId: null,
          leaseUntil: null,
          responseStatus: null,
          lastError: "Stock is outside the current store scope.",
        })
        .where(owns);
    };
    let retryAfter = 0;
    let responseCode: number | null = null;
    try {
      if (stockEvent && data.available === undefined) {
        if (!(await stockAllowed())) return cancelObsolete();
        const available = await getOnlineAvailability(
          delivery.businessId,
          Number(data.locationId),
          meta?.site ?? null,
          [Number(data.variantId)],
          db,
          { websiteOnly: meta?.site != null },
        );
        data.available = available.get(Number(data.variantId)) ?? 0;
        data.asOf = new Date().toISOString();
        const frozen = await db
          .update(webhookDeliveries)
          .set({ payload: { ...data, __event } })
          .where(owns)
          .returning({ id: webhookDeliveries.id });
        if (!frozen.length) return;
      }
      const body = JSON.stringify({
        event: delivery.event,
        data,
        version: 1,
        environment: delivery.payload.test === true ? "test" : "live",
        siteId: meta?.site ?? null,
        source: {
          system: "ezpos",
          channel: typeof data.channel === "string" ? data.channel : (delivery.origin ?? null),
          siteId: meta?.site ?? null,
        },
        resourceVersion: meta?.version ?? null,
        timestamp: delivery.occurred?.toISOString(),
        id: meta?.id ?? "delivery_" + delivery.id,
        test: delivery.payload.test === true,
      });
      const signature = createHmac("sha256", secret).update(body).digest("hex");

      // Frozen retries keep their identity but must still be in the current catalog.
      if (!(await stockAllowed())) return cancelObsolete();
      if (!(await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries).where(owns)).length)
        return;
      const sentAt = new Date().toISOString();
      const next = endpoint.staged && data.test ? decryptSecret(endpoint.staged) : null;
      const sign = (key: string) =>
        "v2=" +
        createHmac("sha256", key)
          .update(sentAt + "." + body)
          .digest("hex");
      const response = await sendSigned(endpoint.url, body, {
        "X-Ezpos-Key-Version": String(endpoint.keyVersion),
        ...(next ? { "X-Ezpos-Signature-Next": sign(next) } : {}),
        ...(endpoint.retired
          ? { "X-Ezpos-Signature-Previous": sign(decryptSecret(endpoint.retired)) }
          : {}),
        "Content-Type": "application/json",
        "X-Ezpos-Event": delivery.event,
        "X-Ezpos-Delivery": String(delivery.id),
        "X-Ezpos-Attempt-Id": token,
        "X-Ezpos-Sent-At": sentAt,
        "X-Ezpos-Signature-V2":
          "v2=" +
          createHmac("sha256", secret)
            .update(sentAt + "." + body)
            .digest("hex"),
        "X-Ezpos-Attempt": String(delivery.attempts + 1),
        "X-Ezpos-Replay": String(delivery.replay),
        "X-Ezpos-Signature": `sha256=${signature}`,
      });
      responseCode = response.status;
      if (response.status === 429 || response.status === 503) {
        const raw = response.retry;
        if (raw)
          retryAfter = Math.min(
            3600,
            Math.max(0, Math.ceil(Number(raw) || (Date.parse(raw) - Date.now()) / 1000 || 0)),
          );
      }
      if (response.status >= 200 && response.status < 300) {
        const proof = createHmac("sha256", next ?? secret)
          .update(token)
          .digest("hex");
        const confirmed = response.confirmation === proof;
        if (data.test && (next || endpoint.verify) && !confirmed)
          throw new Error("Verification response missing");
        await db
          .update(webhookDeliveries)
          .set({
            status: "delivered",
            deliveredAt: new Date(),
            lastError: null,
            leaseId: null,
            leaseUntil: null,
            attempts: delivery.attempts + 1,
            responseStatus: response.status,
          })
          .where(owns);
        if (delivery.payload.test === true && confirmed)
          await db.execute(
            sql`UPDATE webhook_endpoints e SET verified_at=now(),staged_verified=case when ${!!next && confirmed} then now() else staged_verified end FROM webhook_deliveries d WHERE e.id=${delivery.endpointId} AND e.business_id=${delivery.businessId} AND e.status IN ('verifying','active') AND d.id=${delivery.id} AND d.status='delivered' AND d.endpoint_revision=e.revision AND e.revision=${endpoint.revision}`,
          );
        delivered += 1;
      } else {
        throw new Error(`Endpoint responded ${response.status}`);
      }
    } catch (err) {
      if (stockEvent && err instanceof ConflictError) return cancelObsolete();
      const attempts = delivery.attempts + 1;
      const dead = attempts >= delivery.maxAttempts;
      const backoffSeconds = Math.max(retryAfter, Math.min(3600, 2 ** attempts * 15));
      const code = /^Endpoint responded (\d{3})$/.exec((err as Error).message)?.[1];
      const message = code
        ? "Endpoint responded " + code
        : (err as Error).message === "Verification response missing"
          ? "Verification response missing"
          : (err as Error).name === "AbortError"
            ? "Timed out"
            : "Delivery unavailable. Check the destination and retry.";
      await db
        .update(webhookDeliveries)
        .set({
          status: dead ? "failed" : "pending",
          attempts,
          leaseUntil: null,
          leaseId: null,
          responseStatus: responseCode,
          lastError: message.slice(0, 1000),
          nextAttemptAt: now
            ? new Date(now.getTime() + backoffSeconds * 1000)
            : sql`now() + ${backoffSeconds} * interval '1 second'`,
        })
        .where(owns);
      // The monitor groups incidents and notifies active owners only.
      failed += 1;
    }
  }
  // Bound concurrency, preserve order per receiver within this sweep.
  const lanes = new Map<number, typeof due>();
  for (const row of due) {
    if (!lanes.has(row.endpointId)) lanes.set(row.endpointId, []);
    lanes.get(row.endpointId)!.push(row);
  }
  const work = lanes.values();
  await Promise.all(
    Array.from({ length: Math.min(8, lanes.size) }, async () => {
      for (const batch of work)
        for (const delivery of batch) {
          try {
            await deliver(delivery);
          } catch {
            failed++;
            console.error("Webhook worker interrupted", delivery.id);
          }
        }
    }),
  );
  return { delivered, failed };
}

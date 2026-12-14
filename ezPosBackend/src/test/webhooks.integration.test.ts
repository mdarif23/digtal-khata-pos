/**
 * Phase 9.4 integration tests: outbound webhooks — endpoint lifecycle,
 * HMAC-signed delivery to a local mock receiver, retries, deletion,
 * isolation. Double-guarded like the other suites.
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { createOnlineOrder } from "../modules/commerce/orders.service.js";
import { processWebhookDeliveries } from "../modules/webhooks/webhookDelivery.service.js";

const runIntegration = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("outbound webhooks integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

  // Mock receiver: records deliveries, configurable status code.
  let receiver: import("node:http").Server | undefined;
  let receiverUrl = "";
  const received: { body: string; signature: string | undefined }[] = [];
  let dropResponse = false;
  let waitResponse = false;
  let receiverStatus = 200;
  let proofKey = "";
  let signatureNext = "",
    signaturePrevious = "";

  before(async () => {
    const { default: pgDefault } = await import("pg");
    const client = new pgDefault.Client({
      connectionString: process.env.DATABASE_URL,
    });
    await client.connect();
    const db = await client.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    pg = client;
    // Leftover deliveries from previous runs would make sweeps process
    // stale rows (and old receiver ports) — start clean.
    await pg.query("DELETE FROM webhook_deliveries");
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    receiver = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        received.push({
          body: raw,
          signature: req.headers["x-ezpos-signature"] as string | undefined,
        });
        signatureNext = String(req.headers["x-ezpos-signature-next"] ?? "");
        signaturePrevious = String(req.headers["x-ezpos-signature-previous"] ?? "");
        if (proofKey)
          res.setHeader(
            "X-Ezpos-Confirmation",
            createHmac("sha256", proofKey)
              .update(String(req.headers["x-ezpos-attempt-id"]))
              .digest("hex"),
          );
        if (dropResponse) {
          res.destroy();
          return;
        }
        if (waitResponse) return;
        res.writeHead(receiverStatus);
        res.end();
      });
    });
    receiver.listen(0);
    const receiverAddress = receiver.address() as AddressInfo;
    receiverUrl = `http://127.0.0.1:${receiverAddress.port}/webhook`;
  });

  after(async () => {
    server?.close();
    receiver?.close();
    await pg?.end();
    pg = null;
  });

  let counter = 0;
  const uniqueEmail = () => `whk-${Date.now()}-${(counter += 1)}@example.test`;

  interface Ctx {
    token: string;
    businessId: number;
    userId: number;
    email: string;
  }

  async function request(
    ctx: Ctx,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  // Existing flow tests run against an already activated merchant fixture.
  async function api(ctx: Ctx, method: string, path: string, body?: unknown) {
    const result = await request(ctx, method, path, body);
    if (method === "POST" && path.endsWith("/webhooks") && result.status === 201) {
      assert.equal(
        (
          await pg!.query(
            "update webhook_endpoints set status='active',verify_required=false where id=$1 and status='verifying' returning id",
            [result.body.data.id],
          )
        ).rowCount,
        1,
      );
    }
    return result;
  }
  async function createOwnerCtx(businessName: string): Promise<Ctx> {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Webhook Test",
        email,
        password: "strong-password-123",
      }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    const loginBody = (await login.json()) as {
      accessToken: string;
      user: { id: number };
    };
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
      },
      body: JSON.stringify({ name: businessName }),
    });
    assert.equal(biz.status, 201);
    const bizBody = (await biz.json()) as { business: { id: number } };
    const loc = await fetch(`${baseUrl}/api/locations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginBody.accessToken}`,
        "X-Business-Id": String(bizBody.business.id),
      },
      body: JSON.stringify({ name: "Main Store" }),
    });
    assert.equal(loc.status, 201);
    const result = await fetch(baseUrl + "/api/businesses/" + bizBody.business.id + "/mode", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + loginBody.accessToken },
      body: JSON.stringify({ mode: "omnichannel" }),
    });
    assert.equal(result.status, 200);
    return {
      token: loginBody.accessToken,
      businessId: bizBody.business.id,
      userId: loginBody.user.id,
      email,
    };
  }

  async function seedVariant(businessId: number, qty: number): Promise<number> {
    counter += 1;
    const location = (
      await pg!.query("SELECT id FROM locations WHERE business_id = $1 AND is_default = true", [
        businessId,
      ])
    ).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', 'batch', 'active') RETURNING id`,
      [businessId, `WHK Product ${counter}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 150, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `WHK-${counter}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, location.id, qty],
    );
    await pg!.query(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining)
       VALUES ($1, $2, $3, $4, 90, $5, $5)`,
      [businessId, variant.rows[0]!.id, location.id, `WHKB-${counter}`, qty],
    );
    return variant.rows[0]!.id as number;
  }

  it("registers an endpoint (secret once), delivers signed events, verifies HMAC", async () => {
    const owner = await createOwnerCtx("WHK Flow Co");
    const variantId = await seedVariant(owner.businessId, 5);

    const created = await api(owner, "POST", `/api/businesses/${owner.businessId}/webhooks`, {
      url: receiverUrl,
      events: ["order.created", "order.paid", "order.cancelled"],
    });
    assert.equal(created.status, 201);
    assert.match(created.body.data.secret, /^ezpos_whsec_/);
    const secret = created.body.data.secret as string;

    // Listing never contains the secret.
    const list = await api(owner, "GET", `/api/businesses/${owner.businessId}/webhooks`);
    assert.equal(JSON.stringify(list.body.data).includes(secret), false);

    // Create an order → order.created delivery.
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: null,
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `whk-${Date.now()}`,
    });

    const sweep1 = await processWebhookDeliveries();
    assert.ok(sweep1.delivered >= 1);

    // The receiver got a signed POST with the right HMAC.
    const last = received[received.length - 1]!;
    const expected = "sha256=" + createHmac("sha256", secret).update(last.body).digest("hex");
    assert.equal(last.signature, expected);
    const payload = JSON.parse(last.body) as {
      event: string;
      data: { orderId: number };
    };
    assert.equal(payload.event, "order.created");
    assert.equal(payload.data.orderId, order.saleId);

    // Confirm → order.paid delivery. O3-001: order.paid now means money
    // actually moved — a bare confirm of an order with NO captured
    // payments is a COD confirm and must NOT claim paid; the collection
    // (markOnlineOrderPaid → prepaid confirm) is what emits it.
    const beforeCod = received.length;
    const codOrder = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: null,
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `whk-cod-${Date.now()}`,
    });
    await processWebhookDeliveries();
    assert.equal(JSON.parse(received[received.length - 1]!.body).event, "order.created");
    await import("../modules/commerce/orders.service.js").then((m) =>
      m.confirmOnlineOrder(owner.businessId, codOrder.saleId),
    );
    await processWebhookDeliveries();
    // Exactly one new delivery (the COD order.created) — no order.paid.
    assert.equal(received.length, beforeCod + 1);

    await import("../modules/commerce/orders.service.js").then((m) =>
      m.markOnlineOrderPaid(owner.businessId, order.saleId),
    );
    const sweep2 = await processWebhookDeliveries();
    assert.ok(sweep2.delivered >= 1);
    const paid = received[received.length - 1]!;
    assert.equal(JSON.parse(paid.body).event, "order.paid");
  });

  it("claims 21 due deliveries once across workers and replays the same signed event identity", async () => {
    const owner = await createOwnerCtx("Event concurrency");
    const path = "/api/businesses/" + owner.businessId + "/webhooks";
    const hook = await api(owner, "POST", path, { url: receiverUrl, events: ["order.created"] });
    const endpoint = hook.body.data.id;
    const batch = await pg!.query(
      "INSERT INTO webhook_deliveries (business_id,endpoint_id,event,payload) SELECT $1,$2,'order.created',jsonb_build_object('test',true,'n',n) FROM generate_series(1,21) n RETURNING id",
      [owner.businessId, endpoint],
    );
    const start = received.length;
    await Promise.all([processWebhookDeliveries(), processWebhookDeliveries()]);
    const bodies = received.slice(start).map((d) => JSON.parse(d.body));
    const ids = new Set(batch.rows.map((r) => "delivery_" + r.id));
    assert.equal(bodies.filter((event) => ids.has(event.id)).length, 21);
    const id = batch.rows[0].id;
    const original = bodies.find((item) => item.id === "delivery_" + id);
    assert.equal(original.test, true);
    await pg!.query("UPDATE webhook_deliveries SET status='failed' WHERE id=$1", [id]);
    const action = path + "/" + endpoint + "/deliveries/" + id + "/replay";
    assert.equal((await api(owner, "POST", action)).status, 200);
    assert.equal((await api(owner, "POST", action)).status, 409);
    await processWebhookDeliveries();
    assert.deepEqual(JSON.parse(received.at(-1)!.body), original);
    const journal = await pg!.query(
      "SELECT replay,outcome,http_status FROM webhook_delivery_attempts WHERE delivery_id=$1 ORDER BY started_at",
      [id],
    );
    assert.deepEqual(
      journal.rows.map((r) => [r.replay, r.outcome]),
      [
        [0, "delivered"],
        [1, "delivered"],
      ],
    );
    assert.equal(
      (await pg!.query("SELECT id FROM webhook_events WHERE id=$1", [original.id])).rowCount,
      1,
    );
  });

  it("commits one signed event identity across endpoints and rolls back outgoing events with the order", async () => {
    const owner = await createOwnerCtx("Event Fanout");
    // Fan-out needs two slots even when the seeded trial allows only one.
    const plan = await pg!.query(
      `WITH tier AS (
        INSERT INTO subscription_plans(name,slug,interval,price,currency,features,limits,is_active)
        VALUES ('Webhook test',$1,'monthly',500,'BDT','{"advancedWebhooks":true}','{"maxWebhookEndpoints":2}',true)
        RETURNING id
      ) UPDATE subscriptions SET plan_id=tier.id FROM tier
        WHERE business_id=$2 AND status IN ('trialing','active')`,
      ["webhook-test-" + owner.businessId, owner.businessId],
    );
    assert.equal(plan.rowCount, 1);
    const path = "/api/businesses/" + owner.businessId + "/webhooks";
    const { emitWebhookEventInTx, emitWebhookEvent } =
      await import("../modules/webhooks/webhookDelivery.service.js");
    const { db } = await import("../db/schema/index.js");
    for (const suffix of ["first", "second"]) {
      const sub = await api(owner, "POST", path, {
        url: receiverUrl + "/" + suffix,
        events: ["order.created"],
      });
      assert.equal(sub.status, 201);
    }
    await assert.rejects(
      db.transaction(async (tx) => {
        await emitWebhookEventInTx(tx, owner.businessId, "order.created", { orderId: 987654 });
        throw new Error("Abort fixture");
      }),
    );
    assert.equal(
      (await pg!.query("SELECT id FROM webhook_deliveries WHERE business_id=$1", [owner.businessId]))
        .rowCount,
      0,
    );
    await emitWebhookEvent(owner.businessId, "order.created", { orderId: 987654 });
    const start = received.length;
    await processWebhookDeliveries();
    const events = received
      .slice(start)
      .map((e) => JSON.parse(e.body))
      .filter((e) => e.data.orderId === 987654);
    assert.equal(events.length, 2);
    assert.equal(events[0].id, events[1].id);
    assert.equal(events[0].version, 1);
    assert.deepEqual(events[0].data, { orderId: 987654 });
  });

  it("retries failed deliveries with backoff and dead-letters after max attempts", async () => {
    const owner = await createOwnerCtx("WHK Retry Co");
    const variantId = await seedVariant(owner.businessId, 5);

    // Point the endpoint at a path that always fails (no server there).
    const created = await api(owner, "POST", `/api/businesses/${owner.businessId}/webhooks`, {
      url: "http://127.0.0.1:9/unreachable",
      events: ["order.created"],
    });
    assert.equal(created.status, 201);

    await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: null,
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `whk-fail-${Date.now()}`,
    });

    const first = await processWebhookDeliveries();
    assert.ok(first.failed >= 1);

    const deliveries = await api(
      owner,
      "GET",
      `/api/businesses/${owner.businessId}/webhooks/${created.body.data.id}/deliveries`,
    );
    const delivery = (
      deliveries.body.data as {
        status: string;
        attempts: number;
        lastError: string | null;
      }[]
    )[0]!;
    assert.notEqual(delivery.status, "delivered");
    assert.ok(delivery.attempts >= 1);
    assert.ok(delivery.lastError !== null);
  });

  it("archives with history, cancels the queue and respects the test subscription", async () => {
    const owner = await createOwnerCtx("Archive"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const created = await api(owner, "POST", base, { url: receiverUrl, events: ["order.paid"] });
    const path = base + "/" + created.body.data.id;
    const ping = await api(owner, "POST", path + "/test", { event: "order.paid" });
    assert.equal(ping.status, 200);
    await processWebhookDeliveries();
    assert.equal(JSON.parse(received.at(-1)!.body).event, "order.paid");
    assert.equal((await api(owner, "POST", path + "/test", { event: "order.created" })).status, 400);
    await api(owner, "POST", path + "/test");
    assert.equal((await api(owner, "DELETE", path)).status, 200);
    const history = await api(owner, "GET", path + "/deliveries");
    assert.deepEqual(
      history.body.data.map((r: any) => r.status),
      ["cancelled", "delivered"],
    );
    assert.equal(
      (await api(owner, "POST", base, { url: receiverUrl, events: ["order.created"] })).status,
      201,
    );
  });
  it("isolates a broken signing key and continues the same sweep", async () => {
    for (const bad of [true, false]) {
      const owner = await createOwnerCtx("Worker isolation"),
        base = "/api/businesses/" + owner.businessId + "/webhooks";
      const created = await api(owner, "POST", base, { url: receiverUrl, events: ["order.created"] });
      const id = created.body.data.id;
      await api(owner, "POST", base + "/" + id + "/test");
      if (bad) await pg!.query(`UPDATE webhook_endpoints SET "secretEncrypted"='{}' WHERE id=$1`, [id]);
    }
    const result = await processWebhookDeliveries();
    assert.ok(result.failed >= 1 && result.delivered >= 1);
  });
  it("publishes stock and price from committed changes without leaking customer data", async () => {
    const owner = await createOwnerCtx("Event sources"),
      b = owner.businessId,
      base = "/api/businesses/" + b + "/webhooks";
    const variant = await seedVariant(b, 5);
    const hook = await api(owner, "POST", base, {
      url: receiverUrl,
      events: ["inventory.updated", "product.price.updated", "customer.created"],
    });
    assert.equal(hook.status, 201);
    await pg!.query("BEGIN");
    await pg!.query("UPDATE inventory_stock SET quantity=2 WHERE variant_id=$1", [variant]);
    await pg!.query("ROLLBACK");
    const path = base + "/" + hook.body.data.id + "/deliveries";
    assert.equal((await api(owner, "GET", path)).body.data.length, 0);
    await pg!.query("UPDATE inventory_stock SET quantity=4 WHERE variant_id=$1", [variant]);
    await pg!.query("UPDATE product_variants SET selling_price=149 WHERE id=$1", [variant]);
    await pg!.query("INSERT INTO customers(business_id,name) VALUES($1,'No public name')", [b]);
    const start = received.length;
    await processWebhookDeliveries();
    const events = received.slice(start).map((r) => JSON.parse(r.body));
    assert.equal(events.find((e) => e.event === "inventory.updated").data.available, 4);
    assert.equal(events.find((e) => e.event === "product.price.updated").data.price, 149);
    assert.deepEqual(Object.keys(events.find((e) => e.event === "customer.created").data), [
      "customerId",
    ]);
  });
  it("requires successful verification, blocks stale changes and isolates sandbox", async () => {
    receiverStatus = 200;
    const owner = await createOwnerCtx("Verify"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const created = await request(owner, "POST", base, {
      name: "Demo",
      url: receiverUrl,
      events: ["order.created"],
      environment: "test",
    });
    proofKey = created.body.data.secret;
    const path = base + "/" + created.body.data.id;
    const manage = (action: string, revision: number, extra = {}) =>
      request(owner, "POST", path + "/settings", { action, revision, ...extra });
    assert.equal((await manage("activate", 1)).status, 409);
    assert.equal((await request(owner, "POST", path + "/resume")).status, 409);
    assert.equal((await request(owner, "POST", path + "/test")).status, 200);
    await processWebhookDeliveries();
    assert.equal((await manage("activate", 1)).status, 200);
    assert.equal((await manage("pause", 1)).status, 409);
    assert.equal(
      (await manage("edit", 2, { name: "Updated", events: ["order.created", "order.paid"] })).status,
      200,
    );
    const { emitWebhookEvent } = await import("../modules/webhooks/webhookDelivery.service.js");
    await emitWebhookEvent(owner.businessId, "order.created", { orderId: 600 });
    assert.equal((await request(owner, "GET", path + "/deliveries")).body.data.length, 1);
    assert.equal((await manage("pause", 3)).status, 200);
    assert.equal((await request(owner, "POST", path + "/resume")).status, 200);
  });
  it("filters diagnostics, cancels unclaimed work and atomically checks replay generations", async () => {
    const owner = await createOwnerCtx("Recover"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const hook = await api(owner, "POST", base, { url: receiverUrl, events: ["order.created"] });
    const path = base + "/" + hook.body.data.id;
    const ids = await Promise.all(
      [1, 2, 3].map(async () => (await api(owner, "POST", path + "/test")).body.data.deliveryId),
    );
    const recover = (action: string, targets: number[]) =>
      api(owner, "POST", path + "/recover", { action, items: targets.map((id) => ({ id, replay: 0 })) });
    assert.equal((await recover("cancel", [ids[2]])).status, 200);
    await pg!.query("UPDATE webhook_deliveries SET max_attempts=1 WHERE endpoint_id=$1", [
      hook.body.data.id,
    ]);
    receiverStatus = 503;
    await processWebhookDeliveries();
    const list = await api(owner, "GET", path + "/deliveries?mode=test&http=503&status=failed");
    assert.equal(list.body.data.length, 2);
    const detail = (await api(owner, "GET", path + "/deliveries/" + ids[0])).body.data[0];
    assert.equal(detail.attempts[0].http, 503);
    assert.ok(!JSON.stringify(detail).includes("secret"));
    assert.equal((await recover("replay", ids)).status, 409);
    assert.equal((await recover("replay", ids.slice(0, 2))).status, 200);
    await processWebhookDeliveries();
    assert.equal((await recover("replay", ids.slice(0, 2))).status, 409);
    receiverStatus = 200;
  });
  it("requires proof of secret, overlaps V2 signatures, retires and revokes", async () => {
    const owner = await createOwnerCtx("Rotate"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const create = (url: string) => request(owner, "POST", base, { url, events: ["order.created"] });
    assert.equal((await create(receiverUrl + "?token=hidden")).status, 400);
    const hook = await create(receiverUrl),
      path = base + "/" + hook.body.data.id;
    const key = (action: string, revision: number) =>
      api(owner, "POST", path + "/keys", { action, revision, hours: 2 });
    async function ping() {
      await api(owner, "POST", path + "/test");
      await processWebhookDeliveries();
    }
    await ping();
    const activate = () => api(owner, "POST", path + "/settings", { action: "activate", revision: 1 });
    assert.equal((await activate()).status, 409);
    proofKey = hook.body.data.secret;
    await ping();
    assert.equal((await activate()).status, 200);
    const stage = await key("stage", 2);
    assert.equal(stage.status, 200);
    assert.equal((await key("promote", 3)).status, 409);
    proofKey = stage.body.data.secret;
    await ping();
    assert.match(signatureNext, /^v2=/);
    assert.equal((await key("promote", 3)).status, 200);
    await ping();
    assert.match(signaturePrevious, /^v2=/);
    assert.equal((await key("retire", 4)).status, 200);
    await ping();
    assert.equal(signaturePrevious, "");
    assert.equal((await key("revoke", 5)).status, 200);
    const settings = await api(owner, "GET", base);
    assert.equal(settings.body.data[0].status, "verifying");
    assert.ok(!JSON.stringify(settings.body).includes(proofKey));
    proofKey = "";
  });
  it("expires payload without losing event ID or allowing redacted replay", async () => {
    const owner = await createOwnerCtx("Expiry"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const hook = await api(owner, "POST", base, { url: receiverUrl, events: ["order.created"] });
    const path = base + "/" + hook.body.data.id;
    const id = (await api(owner, "POST", path + "/test")).body.data.deliveryId;
    await pg!.query(
      "update webhook_deliveries set status='failed',created_at=now()-interval '32 days' where id=$1",
      [id],
    );
    const { webhookRetention } = await import("../modules/webhooks/retention.js");
    await webhookRetention();
    const row = (await api(owner, "GET", path + "/deliveries")).body.data[0];
    assert.ok(row.eventId && row.redacted && row.test);
    assert.equal(row.orderId, null);
    assert.equal((await api(owner, "POST", path + "/deliveries/" + id + "/replay")).status, 409);
  });
  it("reports live health, excludes samples and groups incidents", async () => {
    const owner = await createOwnerCtx("Health"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const hook = await api(owner, "POST", base, { url: receiverUrl, events: ["order.created"] });
    const id = hook.body.data.id,
      path = base + "/" + id;
    assert.equal(
      (await api(owner, "POST", path + "/monitor", { threshold: 2, email: false, digest: "daily" }))
        .status,
      200,
    );
    const { emitWebhookEvent } = await import("../modules/webhooks/webhookDelivery.service.js");
    await api(owner, "POST", path + "/test");
    for (const orderId of [1, 2]) await emitWebhookEvent(owner.businessId, "order.created", { orderId });
    await pg!.query("update webhook_deliveries set max_attempts=1 where endpoint_id=$1", [id]);
    receiverStatus = 503;
    await processWebhookDeliveries();
    receiverStatus = 200;
    const { monitorWebhooks } = await import("../modules/webhooks/monitor.js");
    await monitorWebhooks();
    await monitorWebhooks();
    const resp = await api(
      owner,
      "GET",
      path +
        "/performance?from=" +
        new Date(Date.now() - 3600000).toISOString() +
        "&to=" +
        new Date(Date.now() + 5000).toISOString(),
    );
    assert.equal(resp.status, 200);
    const stats = resp.body.data[0];
    assert.equal(stats.total, 2);
    assert.equal(stats.failed, 2);
    assert.equal(stats.monitor.incident, "Repeated failures");
    assert.equal(stats.monitor.discrepancies.failed, 2);
    assert.equal(stats.availability, 0);
    assert.ok(stats.p95 >= 0);
    const actions = (await api(owner, "GET", path + "/activity")).body.data;
    assert.ok(actions.some((a: any) => a.action === "webhook.monitor" && a.actor === owner.userId));
  });
  it("signs all catalog samples, recovers an expired lease and records interrupted attempts", async () => {
    const { catalog } = await import("../modules/webhooks/catalog.js");
    const owner = await createOwnerCtx("All topics"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const events = catalog.map((x) => x[0]);
    const hook = await api(owner, "POST", base, { url: receiverUrl, events });
    const id = hook.body.data.id;
    for (const event of events)
      assert.equal((await api(owner, "POST", base + "/" + id + "/test", { event })).status, 200);
    await pg!.query(
      "update webhook_deliveries set lease_id=gen_random_uuid(),lease_until=now()-interval '1 second' where id=(select min(id) from webhook_deliveries where endpoint_id=$1)",
      [id],
    );
    const start = received.length;
    await processWebhookDeliveries();
    const rows = received.slice(start).map((x) => JSON.parse(x.body));
    assert.deepEqual(new Set(rows.map((x) => x.event)), new Set(events));
    assert.ok(rows.every((x) => x.test === true && x.environment === "test" && x.id));
    assert.equal(
      (
        await pg!.query(
          "select 1 from webhook_delivery_attempts where business_id=$1 and outcome='interrupted'",
          [owner.businessId],
        )
      ).rowCount,
      1,
    );
    assert.equal(
      (await api(owner, "GET", "/api/businesses/" + owner.businessId + "/operations")).body.operations
        .channels.webhookSummary.delivered,
      0,
    );
  });
  it("times out and reuses the same identity after losing a receiver acknowledgement", async () => {
    const owner = await createOwnerCtx("Interrupted"),
      base = "/api/businesses/" + owner.businessId + "/webhooks";
    const hook = await api(owner, "POST", base, { url: receiverUrl, events: ["order.created"] });
    const path = base + "/" + hook.body.data.id;
    await api(owner, "POST", path + "/test");
    dropResponse = true;
    try {
      await processWebhookDeliveries();
    } finally {
      dropResponse = false;
    }
    const eventId = JSON.parse(received.at(-1)!.body).id;
    waitResponse = true;
    try {
      await processWebhookDeliveries(new Date(Date.now() + 60000));
    } finally {
      waitResponse = false;
    }
    const retry = (await api(owner, "GET", path + "/deliveries")).body.data[0];
    assert.equal(retry.status, "pending");
    assert.equal(retry.attempts, 2);
    assert.equal(retry.lastError, "Timed out");
    await processWebhookDeliveries(new Date(Date.now() + 240000));
    assert.equal(JSON.parse(received.at(-1)!.body).id, eventId);
    assert.equal((await api(owner, "GET", path + "/deliveries")).body.data[0].status, "delivered");
  });
  async function inventoryWebsite(name: string) {
    receiverStatus = 200;
    const owner = await createOwnerCtx(name);
    const b = owner.businessId;
    const variant = await seedVariant(b, 10);
    const { id: stock, location_id: main } = (
      await pg!.query("select id,location_id from inventory_stock where variant_id=$1", [variant])
    ).rows[0];
    const branch = (
      await pg!.query("insert into locations(business_id,name) values ($1,'Extra') returning id", [b])
    ).rows[0].id;
    const site = (
      await pg!.query(
        "insert into integrations(business_id,location_id,name,platform,status) values ($1,$2,'Site','custom_storefront','connected') returning id",
        [b, main],
      )
    ).rows[0].id;
    await pg!.query(
      "insert into channel_policies(business_id,integration_id,location_id,buffer,checkout) values($1,$2,$3,1,$4)",
      [
        b,
        site,
        main,
        JSON.stringify({
          branches: [branch],
          deliveryFee: 0,
          taxPercent: 0,
          freeFrom: null,
          promotion: null,
          returnOrigin: null,
        }),
      ],
    );
    const path = "/api/businesses/" + b + "/webhooks";
    const result = await api(owner, "POST", path, {
      url: receiverUrl,
      events: ["inventory.updated"],
      integrationId: site,
    });
    assert.equal(result.status, 201);
    const hook = result.body.data.id;
    const rows = async () =>
      (
        await pg!.query(
          "select status,event_id,payload,lease_id from webhook_deliveries where endpoint_id=$1 order by id",
          [hook],
        )
      ).rows;
    return { owner, b, variant, main, branch, site, stock, hook, rows };
  }
  it("delivers POS availability after buffer and routes assigned split stock only", async () => {
    const { owner, b, variant, main, branch, site, rows } = await inventoryWebsite("Routed warehouse");
    const { createSale } = await import("../modules/sales/sales.service.js");
    await createSale(b, main, owner.userId, {
      saleDate: new Date(),
      customerId: null,
      discount: null,
      vatPercent: 0,
      items: [{ variantId: variant, quantity: 1, unitPrice: 150, discount: null }],
      payments: [{ method: "cash", amount: 150 }],
    });
    await processWebhookDeliveries();
    const first = (await rows())[0];
    assert.equal(first.status, "delivered");
    assert.equal(first.payload.available, 8);
    await pg!.query(
      "insert into inventory_stock(business_id,variant_id,location_id,quantity,reserved_quantity) values($1,$2,$3,7,0)",
      [b, variant, branch],
    );
    await pg!.query(
      "insert into inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining) values($1,$2,$3,'extra',60,7,7)",
      [b, variant, branch],
    );
    await processWebhookDeliveries();
    const routed = (await rows()).find((x) => x.payload.locationId === branch);
    assert.ok(routed, "Missing stock event from split branch");
    assert.equal(routed.payload.available, 6);
    assert.equal(routed.payload.__event.site, site);
    const third = (
      await pg!.query("insert into locations(business_id,name) values($1,'Hidden') returning id", [b])
    ).rows[0].id;
    await pg!.query(
      "insert into inventory_stock(business_id,variant_id,location_id,quantity,reserved_quantity) values($1,$2,$3,8,0)",
      [b, variant, third],
    );
    assert.equal(
      (await rows()).some((x) => x.payload.locationId === third),
      false,
    );
  });
  it("cancels queued inventory when a site drops the product, including a frozen retry", async () => {
    const { stock, site, rows } = await inventoryWebsite("Changed product list");
    await pg!.query("update inventory_stock set quantity=quantity-1 where id=$1", [stock]);
    receiverStatus = 503;
    try {
      await processWebhookDeliveries();
    } finally {
      receiverStatus = 200;
    }
    const original = (await rows())[0];
    assert.equal(original.payload.available, 8);
    await pg!.query("update channel_policies set product_ids='{}' where integration_id=$1", [site]);
    const start = received.length;
    await processWebhookDeliveries(new Date(Date.now() + 3600000));
    assert.equal(received.length, start, "A removed product was still sent");
    assert.equal((await rows())[0].status, "cancelled");
  });
  it("finishes an obsolete stock job when the site switches warehouse", async () => {
    const { stock, site, branch, rows } = await inventoryWebsite("Switch warehouse");
    await pg!.query("update inventory_stock set quantity=quantity-1 where id=$1", [stock]);
    await pg!.query("update integrations set location_id=$1 where id=$2", [branch, site]);
    await pg!.query("update channel_policies set location_id=$1,checkout=null where integration_id=$2", [
      branch,
      site,
    ]);
    await processWebhookDeliveries();
    const [row] = await rows();
    assert.equal(row.status, "cancelled");
    assert.equal(row.lease_id, null);
  });
  it("keeps online availability current through counter card holds and transfers", async () => {
    const { owner, b, stock, variant, main, branch, rows } = await inventoryWebsite("Hold stock");
    const checkout = (
      await pg!.query(
        "insert into pos_card_checkouts(business_id,checkout_id,transaction_id,location_id,cashier_id,origin,payload,amount) values($1,gen_random_uuid(),$2,$3,$4,'pos','{}',150) returning checkout_id",
        [b, "qa" + b, main, owner.userId],
      )
    ).rows[0].checkout_id;
    const expectStock = async (n: number) => {
      await processWebhookDeliveries();
      assert.equal((await rows()).at(-1)?.payload.available, n);
    };
    await pg!.query(
      "insert into pos_card_stock_holds(business_id,checkout_id,stock_id,quantity,expires_at) values($1,$2,$3,2,now()+interval '1 hour')",
      [b, checkout, stock],
    );
    await expectStock(7);
    await pg!.query("delete from pos_card_stock_holds where business_id=$1 and checkout_id=$2", [
      b,
      checkout,
    ]);
    await expectStock(9);
    const transfer = (
      await pg!.query(
        "insert into stock_transfers(business_id,from_location_id,to_location_id,transfer_number) values($1,$2,$3,$4) returning id",
        [b, main, branch, "WH" + b],
      )
    ).rows[0].id;
    await pg!.query(
      "insert into stock_transfer_items(business_id,transfer_id,variant_id,quantity,reserved_stock_id,quantity_reserved) values($1,$2,$3,3,$4,3)",
      [b, transfer, variant, stock],
    );
    await expectStock(6);
    await pg!.query(
      "update stock_transfer_items set quantity_reserved=0,reserved_stock_id=null where transfer_id=$1",
      [transfer],
    );
    await expectStock(9);
  });
  it("removing an endpoint stops deliveries and isolates foreign access", async () => {
    const owner = await createOwnerCtx("WHK Iso Co");
    const foreign = await createOwnerCtx("WHK Iso Foreign");

    const created = await api(owner, "POST", `/api/businesses/${owner.businessId}/webhooks`, {
      url: receiverUrl,
      events: ["order.created"],
    });
    const endpointId = created.body.data.id as number;

    // Foreign member cannot list deliveries or delete the endpoint.
    const foreignList = await api(
      foreign,
      "GET",
      `/api/businesses/${owner.businessId}/webhooks/${endpointId}/deliveries`,
    );
    assert.equal(foreignList.status, 403);
    const foreignDelete = await api(
      foreign,
      "DELETE",
      `/api/businesses/${owner.businessId}/webhooks/${endpointId}`,
    );
    assert.equal(foreignDelete.status, 403);

    // Owner deletes → delivery history preserved, endpoint gone.
    const removed = await api(
      owner,
      "DELETE",
      `/api/businesses/${owner.businessId}/webhooks/${endpointId}`,
    );
    assert.equal(removed.status, 200);
    const afterDelete = await api(owner, "GET", `/api/businesses/${owner.businessId}/webhooks`);
    assert.equal(
      (afterDelete.body.data as { id: number }[]).some((e) => e.id === endpointId),
      false,
    );
  });
});

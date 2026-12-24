/**
 * Product Demand Tracker — Phase 4 (customer interest & notifications).
 *
 * Replicates the EXACT owner flows against the real HTTP app: update a
 * request's interest, receive the requested product, then tell the
 * customers who asked for it — through the EXISTING comms stack (queueAndSend:
 * consent, daily cap, provider selection, message log inherited). Verifies
 * the per-request notify-once guard, opt-out marking, anonymous contact
 * fallback, no-provider degradation, and the notify-before-available guard.
 *
 * Double-guarded: runs ONLY with INTEGRATION_TESTS=1 AND DATABASE_URL
 * pointing at ezpos_test.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { createOwnerCtx, type OwnerCtx } from "./helpers/fixtures.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("demand tracker phase 4 — customer interest & notifications", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pgClient: import("pg").Client | null = null;
  let owner: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let other: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let mainLocationId = 0;
  let unitId = 0;
  let otherLocationId = 0;

  before(async () => {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const db = await client.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    pgClient = client;
    await ensureRbacSeed();
    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    owner = await createOwnerCtx(baseUrl, `Demand P4 owner ${Date.now()}`);
    other = await createOwnerCtx(baseUrl, `Demand P4 other ${Date.now()}`);

    const rows = await dbQuery(
      "SELECT id FROM locations WHERE business_id = $1 ORDER BY id",
      [owner.businessId],
    );
    mainLocationId = rows[0]!.id;
    const units = await dbQuery(
      "SELECT id FROM units WHERE business_id = $1 ORDER BY id LIMIT 1",
      [owner.businessId],
    );
    unitId = units[0]!.id;
    const otherLocationRows = await dbQuery(
      "SELECT id FROM locations WHERE business_id = $1 ORDER BY id",
      [other.businessId],
    );
    otherLocationId = otherLocationRows[0]!.id;
  });

  after(async () => {
    server?.close();
    await pgClient?.end();
  });

  async function api(
    ctx: OwnerCtx,
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
        "X-Location-Id": String(mainLocationId),
        ...extraHeaders,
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

  async function dbQuery(sql: string, params: unknown[] = []): Promise<any[]> {
    return (await pgClient!.query(sql, params)).rows;
  }

  const detailOf = async (demandId: number) => {
    const res = await api(owner, "GET", `/api/product-demands/${demandId}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };

  /** Demand → product (quick-create) → PO → full receive → available. */
  async function demandToAvailable(name: string): Promise<number> {
    for (let i = 0; i < 2; i += 1) {
      const res = await api(owner, "POST", "/api/product-demands/requests", {
        name,
      });
      assert.equal(res.status, 201);
    }
    const list = await api(
      owner,
      "GET",
      `/api/product-demands?search=${encodeURIComponent(name)}`,
    );
    const row = (list.body.data as { id: number; name: string }[]).find(
      (r) => r.name === name,
    );
    assert.ok(row);
    const demandId = row.id;
    await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "under_review",
    });
    await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "approved",
    });
    const created = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-product`,
      { unitId, sellingPrice: 100 },
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const po = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/create-purchase-order`,
      {
        variantId: created.body.data.variantId,
        quantity: 5,
        purchasePrice: 40,
      },
    );
    assert.equal(po.status, 201, JSON.stringify(po.body));
    const itemsRes = await api(owner, "GET", "/api/purchases/items");
    const allItems = itemsRes.body as Array<{
      id: number;
      purchaseId: number;
      trackingType: string;
    }>;
    const purchaseItems = allItems.filter((i) => i.purchaseId === po.body.data.purchaseId);
    const received = await api(owner, "POST", "/api/purchases/receive", {
      purchaseId: po.body.data.purchaseId,
      items: purchaseItems.map((item) => ({
        itemId: item.id,
        trackingType: item.trackingType,
        receiveNow: 5,
        unitCost: 40,
        sellingPrice: 100,
        batches: [],
        serialNumbers: [],
      })),
      paymentAmount: 0,
      paymentMethod: "cash",
    });
    assert.equal(received.status, 201, JSON.stringify(received.body));
    const detail = await detailOf(demandId);
    assert.equal(detail.demand.status, "available");
    return demandId;
  }

  // -----------------------------------------------------------------------
  // 1. Interest updates recompute confirmed-interest metrics
  // -----------------------------------------------------------------------
  it("updates a request's interest status and recomputes the demand metric", async () => {
    const customer = await api(owner, "POST", "/api/customers", {
      name: "Karim Mia",
      phone: "01711000010",
    });
    const customerId = (customer.body as { id: number }).id;
    const first = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Desk Organizer Set",
      customerId,
      interestStatus: "none",
    });
    assert.equal(first.status, 201);
    const demandId = first.body.data.demand.id as number;
    const requestId = first.body.data.request.id as number;

    const promote = await api(
      owner,
      "PATCH",
      `/api/product-demands/${demandId}/requests/${requestId}`,
      { interestStatus: "wants_notification" },
    );
    assert.equal(promote.status, 200, JSON.stringify(promote.body));
    let detail = await detailOf(demandId);
    assert.equal(detail.demand.confirmedInterestCount, 1);

    const drop = await api(
      owner,
      "PATCH",
      `/api/product-demands/${demandId}/requests/${requestId}`,
      { interestStatus: "no_longer_interested" },
    );
    assert.equal(drop.status, 200);
    detail = await detailOf(demandId);
    assert.equal(detail.demand.confirmedInterestCount, 0);

    const invalid = await api(
      owner,
      "PATCH",
      `/api/product-demands/${demandId}/requests/${requestId}`,
      { interestStatus: "purchased" },
    );
    assert.equal(invalid.status, 400, "purchased is derived, not stored");

    const foreign = await api(
      other,
      "PATCH",
      `/api/product-demands/${demandId}/requests/${requestId}`,
      { interestStatus: "interested" },
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(foreign.status, 404);
  });

  // -----------------------------------------------------------------------
  // 2. Notify-before-available guard
  // -----------------------------------------------------------------------
  it("refuses notifications until the product is actually available", async () => {
    const first = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Too Early Probe",
      interestStatus: "wants_notification",
    });
    const demandId = first.body.data.demand.id as number;
    const res = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/notify-customers`,
      { channel: "sms" },
    );
    assert.equal(res.status, 400);
  });

  // -----------------------------------------------------------------------
  // 3. Happy path with a console provider: consent + fallback + marks
  // -----------------------------------------------------------------------
  it("notifies interested customers once, honoring opt-out and contact fallback", async () => {
    // The test-friendly console provider (dev provider marks sent).
    const provider = await api(owner, "PUT", "/api/comms/providers", {
      channel: "sms",
      providerKey: "console",
      isDefault: true,
      isActive: true,
    });
    assert.equal(provider.status, 200, JSON.stringify(provider.body));

    const normalCustomer = await api(owner, "POST", "/api/customers", {
      name: "Rahima Khatun",
      phone: "01711000011",
    });
    const normalId = (normalCustomer.body as { id: number }).id;
    const optedOut = await api(owner, "POST", "/api/customers", {
      name: "Opt Out Rahim",
      phone: "01711000012",
    });
    const optedOutId = (optedOut.body as { id: number }).id;
    const consent = await api(
      owner,
      "PATCH",
      `/api/customers/${optedOutId}/consent`,
      { transactionalOptOut: true },
    );
    assert.equal(consent.status, 200, JSON.stringify(consent.body));

    const demandId = await demandToAvailable("Exam Geometry Box");

    // Add interested requests AFTER the demand already has 2 neutral ones.
    const r1 = await api(owner, "POST", "/api/product-demands/requests", {
      name: "exam geometry box", // aggregates into the same demand
      customerId: normalId,
      interestStatus: "wants_notification",
    });
    assert.equal(r1.status, 201);
    const r2 = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Exam Geometry Box",
      customerName: "Walk-in Tapas",
      contactPhone: "01711000013",
      interestStatus: "interested",
    });
    assert.equal(r2.status, 201);
    const r3 = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Exam Geometry Box",
      customerId: optedOutId,
      interestStatus: "wants_notification",
    });
    assert.equal(r3.status, 201);
    const r4 = await api(owner, "POST", "/api/product-demands/requests", {
      name: "Exam Geometry Box",
      customerName: "No Contact Nila",
      interestStatus: "wants_notification",
    });
    assert.equal(r4.status, 201);

    const notify = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/notify-customers`,
      { channel: "sms" },
    );
    assert.equal(notify.status, 200, JSON.stringify(notify.body));
    const data = notify.body.data;
    assert.equal(data.sent, 2, "normal customer + anonymous with phone");
    assert.equal(data.skipped, 2, "opted-out + no-contact");
    assert.equal(data.failed, 0);

    const byRequest = new Map<number, any>(
      data.outcomes.map((o: any) => [o.requestId, o]),
    );
    const r1Outcome = byRequest.get(r1.body.data.request.id);
    assert.equal(r1Outcome.status, "sent");
    assert.equal(r1Outcome.recipient, "01711000011");
    const r2Outcome = byRequest.get(r2.body.data.request.id);
    assert.equal(r2Outcome.status, "sent", "anonymous typed phone is used");
    assert.equal(r2Outcome.recipient, "01711000013");
    const r3Outcome = byRequest.get(r3.body.data.request.id);
    assert.equal(r3Outcome.status, "skipped");
    assert.equal(r3Outcome.reason, "transactional_opted_out");
    assert.equal(r3Outcome.marked, true, "opt-out is permanent — marked");
    const r4Outcome = byRequest.get(r4.body.data.request.id);
    assert.equal(r4Outcome.status, "skipped");
    assert.equal(r4Outcome.reason, "no_contact_for_channel");
    assert.equal(r4Outcome.marked, false);

    // comm_messages log: transactional, product_arrived, correct entity ids.
    const messages = await dbQuery(
      "SELECT template_key, message_class, entity_type, entity_id, recipient, status, body FROM comm_messages WHERE business_id = $1 AND template_key = 'product_arrived' ORDER BY id",
      [owner.businessId],
    );
    assert.equal(messages.length, 2);
    assert.ok(messages.every((m) => m.message_class === "transactional"));
    assert.ok(messages.every((m) => m.status === "sent"));
    assert.ok(
      messages.some((m) => m.entity_id === r1.body.data.request.id &&
        String(m.body).includes("Exam Geometry Box")),
      "template rendered the product name",
    );

    // Per-request guard: notified rows are never re-selected.
    const again = await api(
      owner,
      "POST",
      `/api/product-demands/${demandId}/notify-customers`,
      { channel: "sms" },
    );
    assert.equal(again.status, 200);
    const againData = again.body.data;
    assert.equal(againData.sent, 0);
    assert.equal(againData.skipped, 1, "only the unmarked no-contact remains");
    assert.equal(againData.failed, 0);
  });

  // -----------------------------------------------------------------------
  // 4. No-provider degradation: failed, unmarked, retryable
  // -----------------------------------------------------------------------
  it("degrades gracefully without a provider (failed, nothing marked)", async () => {
    const first = await api(
      other,
      "POST",
      "/api/product-demands/requests",
      {
        name: "No Provider Probe",
        contactPhone: "01711000099",
        interestStatus: "wants_notification",
      },
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(first.status, 201);
    const demandId = first.body.data.demand.id as number;
    // other business: approve → product → PO → receive (no provider set up).
    await api(other, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "under_review",
    }, { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) });
    await api(other, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "approved",
    }, { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) });
    const otherUnits = await dbQuery(
      "SELECT id FROM units WHERE business_id = $1 LIMIT 1",
      [other.businessId],
    );
    const created = await api(
      other,
      "POST",
      `/api/product-demands/${demandId}/create-product`,
      { unitId: otherUnits[0]!.id, sellingPrice: 50 },
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(created.status, 201);
    const po = await api(
      other,
      "POST",
      `/api/product-demands/${demandId}/create-purchase-order`,
      { variantId: created.body.data.variantId, quantity: 3, purchasePrice: 20 },
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(po.status, 201);
    const itemsRes = await api(
      other,
      "GET",
      "/api/purchases/items",
      undefined,
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    const purchaseItems = (itemsRes.body as Array<{
      id: number;
      purchaseId: number;
      trackingType: string;
    }>).filter((i) => i.purchaseId === po.body.data.purchaseId);
    const received = await api(
      other,
      "POST",
      "/api/purchases/receive",
      {
        purchaseId: po.body.data.purchaseId,
        items: purchaseItems.map((item) => ({
          itemId: item.id,
          trackingType: item.trackingType,
          receiveNow: 3,
          unitCost: 20,
          sellingPrice: 50,
          batches: [],
          serialNumbers: [],
        })),
        paymentAmount: 0,
        paymentMethod: "cash",
      },
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(received.status, 201);

    const notify = await api(
      other,
      "POST",
      `/api/product-demands/${demandId}/notify-customers`,
      { channel: "sms" },
      { "X-Business-Id": String(other.businessId), "X-Location-Id": String(otherLocationId) },
    );
    assert.equal(notify.status, 200, JSON.stringify(notify.body));
    assert.equal(notify.body.data.failed, 1);
    assert.equal(notify.body.data.sent, 0);
    const outcome = notify.body.data.outcomes[0];
    assert.equal(outcome.reason, "no_provider_configured");
    assert.equal(outcome.marked, false, "failed stays retryable");

    const rows = await dbQuery(
      "SELECT notification_sent_at FROM product_demand_requests WHERE id = $1",
      [outcome.requestId],
    );
    assert.equal(rows[0]!.notification_sent_at, null);
  });

  // -----------------------------------------------------------------------
  // 5. Detail carries per-request notified markers
  // -----------------------------------------------------------------------
  it("detail shows which requests were already notified", async () => {
    const list = await api(
      owner,
      "GET",
      "/api/product-demands?search=Exam Geometry Box",
    );
    const row = (list.body.data as { id: number }[])[0]!;
    const detail = await detailOf(row.id);
    const notified = detail.requests.filter(
      (r: any) => r.notificationSentAt !== null,
    );
    assert.equal(notified.length, 3, "2 sent + 1 opted-out marked");
    const unnotified = detail.requests.filter(
      (r: any) => r.notificationSentAt === null,
    );
    assert.ok(unnotified.length >= 1);
  });
});

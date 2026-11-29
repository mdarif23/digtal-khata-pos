/**
 * Product Demand Tracker — Phase 2 (demand dashboard).
 *
 * Replicates the EXACT owner flows against the real HTTP app: open the
 * tracker page (dashboard stats + filtered list), open a demand's detail
 * (requests timeline + status history + live stock), merge a duplicate
 * into a survivor, and configure thresholds. Also verifies the owner
 * signals built on the existing notification center: level-crossing
 * (per-day dedupe) and the stale-review sweep.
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
import { runDemandStaleSweep } from "../modules/demandTracker/demandNotifications.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("demand tracker phase 2 — dashboard, detail, merge, settings, notifications", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pgClient: import("pg").Client | null = null;
  let owner: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let other: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let mainLocationId = 0;
  let secondLocationId = 0;
  let customerId = 0;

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

    owner = await createOwnerCtx(baseUrl, `Demand P2 owner ${Date.now()}`);
    other = await createOwnerCtx(baseUrl, `Demand P2 other ${Date.now()}`);

    const rows = await dbQuery(
      "SELECT id FROM locations WHERE business_id = $1 ORDER BY id",
      [owner.businessId],
    );
    mainLocationId = rows[0]!.id;
    const loc = await api(owner, "POST", "/api/locations", { name: "Second Outlet" });
    secondLocationId = (loc.body as { data: { id: number } }).data.id;

    const customer = await api(owner, "POST", "/api/customers", {
      name: "Nusrat Jahan",
      phone: "01711000002",
    });
    customerId = (customer.body as { id: number }).id;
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

  function recordRequest(
    body: Record<string, unknown>,
    locationId: number = mainLocationId,
  ) {
    return api(
      owner,
      "POST",
      "/api/product-demands/requests",
      body,
      { "X-Location-Id": String(locationId) },
    );
  }

  const demandId = (res: { body: any }) => res.body.data.demand.id as number;

  // -----------------------------------------------------------------------
  // 1. Dashboard stats over seeded demands
  // -----------------------------------------------------------------------
  let demandA = 0; // 4 requests, two locations, one customer → high
  let demandB = 0; // duplicate of A by name variant → merge source later

  before(async () => {
    // demandA: 3 requests at Main Store + 1 at Second Outlet.
    for (let i = 0; i < 3; i += 1) {
      const res = await recordRequest({
        name: "Stapler Heavy Duty",
        customerId: i === 0 ? customerId : undefined,
      });
      assert.equal(res.status, 201);
    }
    const fourth = await recordRequest(
      { name: "stapler heavy duty" },
      secondLocationId,
    );
    demandA = demandId(fourth);
    assert.equal(fourth.body.data.demand.level, "high");

    // demandB: same product spelled differently → separate demand (1 req).
    const dup = await recordRequest({ name: "Heavy Duty Stapler" });
    demandB = demandId(dup);
  });

  it("dashboard stats match the seeded demands", async () => {
    const res = await api(owner, "GET", "/api/product-demands/dashboard");
    assert.equal(res.status, 200);
    const stats = res.body.data;
    assert.ok(stats.totalDemands >= 2);
    assert.ok(stats.totalRequests >= 5);
    assert.equal(stats.uniqueCustomers, 1, "one linked customer across demands");
    assert.ok(stats.highDemand >= 1, "Stapler Heavy Duty is high at default 3");
    assert.ok(stats.awaitingReview >= 2);
    assert.equal(stats.approved, 0);
    assert.equal(stats.ordered, 0);
    assert.equal(stats.available, 0);
  });

  // -----------------------------------------------------------------------
  // 2. Detail endpoint: requests timeline + history + live stock
  // -----------------------------------------------------------------------
  it("detail returns requests, history and (linked) per-location stock", async () => {
    // Walk A into approved so history has rows.
    await api(owner, "PATCH", `/api/product-demands/${demandA}/status`, {
      status: "under_review",
      reason: "checking suppliers",
    });
    await api(owner, "PATCH", `/api/product-demands/${demandA}/status`, {
      status: "approved",
    });

    const detail = await api(owner, "GET", `/api/product-demands/${demandA}`);
    assert.equal(detail.status, 200);
    const data = detail.body.data;
    assert.equal(data.demand.id, demandA);
    assert.equal(data.demand.status, "approved");
    assert.equal(data.demand.level, "high");
    assert.equal(data.requestsTotal, 4);
    assert.ok(data.requests.length >= 4);
    // Customer-linked request carries the customer name; anonymous ones don't.
    const linked = data.requests.find((r: any) => r.customerId === customerId);
    assert.ok(linked);
    assert.equal(linked.customerName, "Nusrat Jahan");
    const anonymous = data.requests.find((r: any) => r.customerId === null);
    assert.ok(anonymous);
    assert.equal(anonymous.customerName, null);
    // Both locations appear on the timeline.
    const locationNames = new Set(data.requests.map((r: any) => r.locationId));
    assert.ok(locationNames.has(mainLocationId));
    assert.ok(locationNames.has(secondLocationId));
    // History: new → under_review → approved (newest first).
    assert.deepEqual(
      data.history.map((h: any) => h.to_status ?? h.toStatus),
      ["approved", "under_review", "new"],
    );
    // Not linked to a product yet → no stock block.
    assert.equal(data.stockByLocation, null);
  });

  it("detail shows per-location stock once a product is linked", async () => {
    // Phase 3 ships the link endpoint; for this read-path test the
    // linkage is seeded directly (same state the endpoint will produce).
    const units = await dbQuery(
      "SELECT id FROM units WHERE business_id = $1 LIMIT 1",
      [owner.businessId],
    );
    const product = await api(owner, "POST", "/api/product", {
      name: "Stapler Heavy Duty",
      categoryId: null,
      brandId: null,
      unitId: units[0]!.id,
      description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: "none",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: "purchase",
      variants: [
        {
          sku: "P2-STAPLER-HD",
          barcode: null,
          sellingPrice: 350,
          alertQuantity: 5,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: "P2-STAPLER",
          purchasePrice: 200,
          quantity: 0,
          expiryDate: null,
        },
      ],
    });
    assert.equal(product.status, 201, JSON.stringify(product.body));
    const variantRows = await dbQuery(
      "SELECT id FROM product_variants WHERE sku = $1 AND business_id = $2",
      ["P2-STAPLER-HD", owner.businessId],
    );
    const variantId = variantRows[0]!.id;
    const productRows = await dbQuery(
      "SELECT product_id FROM product_variants WHERE id = $1",
      [variantId],
    );
    await pgClient!.query(
      `UPDATE product_demands SET product_id = $1, variant_id = $2 WHERE id = $3`,
      [productRows[0]!.product_id, variantId, demandA],
    );
    await pgClient!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity)
       VALUES ($1, $2, $3, 12)
       ON CONFLICT (business_id, variant_id, location_id)
       DO UPDATE SET quantity = EXCLUDED.quantity`,
      [owner.businessId, variantId, mainLocationId],
    );

    const detail = await api(owner, "GET", `/api/product-demands/${demandA}`);
    assert.equal(detail.status, 200);
    const stock = detail.body.data.stockByLocation;
    assert.ok(Array.isArray(stock) && stock.length >= 1);
    const main = stock.find((s: any) => s.locationId === mainLocationId);
    assert.ok(main);
    assert.equal(main.quantity, 12);
  });

  // -----------------------------------------------------------------------
  // 3. List upgrades: level filter, availability, date window, locations
  // -----------------------------------------------------------------------
  it("list filters by computed level and counts requesting locations", async () => {
    const high = await api(
      owner,
      "GET",
      "/api/product-demands?level=high&pageSize=100",
    );
    assert.equal(high.status, 200);
    const highRows = high.body.data as { id: number; level: string }[];
    assert.ok(highRows.length >= 1);
    assert.ok(highRows.every((r) => r.level === "high"));
    assert.ok(highRows.some((r) => r.id === demandA));

    const none = await api(
      owner,
      "GET",
      "/api/product-demands?level=very_high&pageSize=100",
    );
    const noneRows = none.body.data as { id: number }[];
    assert.ok(!noneRows.some((r) => r.id === demandA));

    // A appears in BOTH locations' request lists.
    const withCounts = highRows.find((r) => r.id === demandA) as any;
    assert.equal(withCounts.locationsCount, 2);

    // Date window: today only → includes A; last year → excludes it.
    const today = new Date().toISOString().slice(0, 10);
    const inWindow = await api(
      owner,
      "GET",
      `/api/product-demands?dateFrom=${today}&dateTo=${today}&pageSize=100`,
    );
    assert.ok(
      (inWindow.body.data as { id: number }[]).some((r) => r.id === demandA),
    );
    const outWindow = await api(
      owner,
      "GET",
      "/api/product-demands?dateFrom=2020-01-01&dateTo=2020-01-02&pageSize=100",
    );
    assert.equal((outWindow.body.data as { id: number }[]).length, 0);
  });

  // -----------------------------------------------------------------------
  // 4. Merge: requests move, metrics recompute, source excluded
  // -----------------------------------------------------------------------
  it("merges a duplicate demand into the survivor and preserves requests", async () => {
    const merge = await api(
      owner,
      "POST",
      `/api/product-demands/${demandB}/merge`,
      { targetDemandId: demandA, reason: "same product, different spelling" },
    );
    assert.equal(merge.status, 200, JSON.stringify(merge.body));

    const detail = await api(owner, "GET", `/api/product-demands/${demandA}`);
    assert.equal(detail.body.data.demand.requestCount, 5);
    assert.equal(detail.body.data.requestsTotal, 5);

    // Source is excluded from the list but its history is preserved.
    const list = await api(
      owner,
      "GET",
      "/api/product-demands?pageSize=100",
    );
    assert.ok(
      !(list.body.data as { id: number }[]).some((r) => r.id === demandB),
      "merged source must disappear from the list",
    );
    const history = await dbQuery(
      "SELECT to_status, reason FROM product_demand_status_history WHERE demand_id = $1 ORDER BY id DESC LIMIT 1",
      [demandB],
    );
    assert.equal(history[0]!.to_status, "merged");
    assert.ok(String(history[0]!.reason).includes(`#${demandA}`));
    const sourceRow = await dbQuery(
      "SELECT merged_into_id FROM product_demands WHERE id = $1",
      [demandB],
    );
    assert.equal(sourceRow[0]!.merged_into_id, demandA);

    // Guard rails.
    const remerge = await api(
      owner,
      "POST",
      `/api/product-demands/${demandB}/merge`,
      { targetDemandId: demandA },
    );
    assert.equal(remerge.status, 400, "source already merged");
    const selfMerge = await api(
      owner,
      "POST",
      `/api/product-demands/${demandA}/merge`,
      { targetDemandId: demandA },
    );
    assert.equal(selfMerge.status, 400, "self merge rejected");
    const foreign = await api(
      other,
      "POST",
      `/api/product-demands/${demandA}/merge`,
      { targetDemandId: demandB },
    );
    assert.equal(foreign.status, 404, "foreign demand reads as missing");
  });

  // -----------------------------------------------------------------------
  // 5. Settings: defaults, patch, validation, threshold effect
  // -----------------------------------------------------------------------
  it("reads default settings, patches them, validates ordering, and levels follow", async () => {
    const defaults = await api(owner, "GET", "/api/product-demands/settings");
    assert.equal(defaults.status, 200);
    assert.equal(defaults.body.data.potentialThreshold, 2);
    assert.equal(defaults.body.data.highThreshold, 3);
    assert.equal(defaults.body.data.veryHighThreshold, 5);
    assert.equal(defaults.body.data.ownerNotificationsEnabled, true);
    assert.equal(defaults.body.data.staleReviewDays, 7);

    const bad = await api(owner, "PATCH", "/api/product-demands/settings", {
      potentialThreshold: 5,
      highThreshold: 3,
      veryHighThreshold: 8,
      ownerNotificationsEnabled: true,
      staleReviewDays: 7,
    });
    assert.equal(bad.status, 400, "descending thresholds rejected");

    const patched = await api(owner, "PATCH", "/api/product-demands/settings", {
      potentialThreshold: 4,
      highThreshold: 6,
      veryHighThreshold: 9,
      ownerNotificationsEnabled: true,
      staleReviewDays: 1,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.data.highThreshold, 6);

    // Existing 5-request demand sits between the NEW potential (4) and
    // high (6) thresholds.
    const detail = await api(owner, "GET", `/api/product-demands/${demandA}`);
    assert.equal(detail.body.data.demand.level, "potential");
    // …and the list level filter agrees.
    const potential = await api(
      owner,
      "GET",
      "/api/product-demands?level=potential&pageSize=100",
    );
    assert.ok(
      (potential.body.data as { id: number }[]).some((r) => r.id === demandA),
    );
  });

  // -----------------------------------------------------------------------
  // 6. Owner notification on level crossing (per-day dedupe) + opt-out
  // -----------------------------------------------------------------------
  it("notifies once per level per day when a demand crosses high, and honors opt-out", async () => {
    // A FRESH demand, so the run's earlier crossings cannot collide with
    // the per-day dedupe keys. Thresholds are 4/6/9 (patched above):
    // requests 1-3 = new, 4-5 = potential (no signal), 6 crosses high,
    // 9 crosses very_high.
    const notificationsFor = async (demandId_: number, businessId_: number) =>
      dbQuery(
        "SELECT kind, dedupe_key, severity FROM notifications WHERE business_id = $1 AND kind = 'product_demand' AND payload->>'demandId' = $2 ORDER BY id",
        [businessId_, String(demandId_)],
      );

    let probeId = 0;
    const probe = async () => {
      const res = await recordRequest({ name: "Notification Probe" });
      assert.equal(res.status, 201);
      probeId = demandId(res);
      return res.body.data.demand.level as string;
    };

    assert.equal(await probe(), "new"); // 1
    assert.equal(await probe(), "new"); // 2
    assert.equal(await probe(), "new"); // 3
    assert.equal(await probe(), "potential"); // 4 — no signal below high
    await probe(); // 5 — still potential
    let rows = await notificationsFor(probeId, owner.businessId);
    assert.equal(rows.length, 0, "no notifications below high");

    assert.equal(await probe(), "high"); // 6 — crosses high
    rows = await notificationsFor(probeId, owner.businessId);
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.dedupe_key, /demand\.level/);
    assert.match(rows[0]!.dedupe_key, /:high/);
    assert.equal(rows[0]!.severity, "warning");

    assert.equal(await probe(), "high"); // 7 — same level, same day
    rows = await notificationsFor(probeId, owner.businessId);
    assert.equal(rows.length, 1, "per-day dedupe suppresses repeats");

    await probe(); // 8 — still high
    assert.equal(await probe(), "very_high"); // 9 — crosses very_high
    rows = await notificationsFor(probeId, owner.businessId);
    assert.equal(rows.length, 2);
    assert.match(rows[1]!.dedupe_key, /:very_high/);
    assert.equal(rows[1]!.severity, "critical");

    // Opt-out: the other business disables notifications, then crosses its
    // high threshold — it must stay silent.
    const optOut = await api(other, "PATCH", "/api/product-demands/settings", {
      potentialThreshold: 2,
      highThreshold: 3,
      veryHighThreshold: 5,
      ownerNotificationsEnabled: false,
      staleReviewDays: 7,
    });
    assert.equal(optOut.status, 200);
    for (let i = 0; i < 3; i += 1) {
      const res = await api(
        other,
        "POST",
        "/api/product-demands/requests",
        { name: "Opt Out Probe" },
        { "X-Business-Id": String(other.businessId) },
      );
      assert.equal(res.status, 201);
    }
    const otherRows = await dbQuery(
      "SELECT id FROM notifications WHERE business_id = $1 AND kind = 'product_demand'",
      [other.businessId],
    );
    assert.equal(otherRows.length, 0, "opted-out business gets no demand notification");
  });

  // -----------------------------------------------------------------------
  // 7. Stale-review sweep: backdated demand → one per-day notification
  // -----------------------------------------------------------------------
  it("stale sweep notifies for long-untouched review demands, deduped per day", async () => {
    // demandA is approved (not stale-eligible). Create a fresh demand and
    // backdate it beyond the patched staleReviewDays = 1.
    const fresh = await recordRequest({ name: "Sticky Notes Cube" });
    const staleId = demandId(fresh);
    await api(owner, "PATCH", `/api/product-demands/${staleId}/status`, {
      status: "under_review",
    });
    await dbQuery(
      `UPDATE product_demands
       SET created_at = now() - interval '3 days',
           last_requested_at = now() - interval '3 days'
       WHERE id = $1`,
      [staleId],
    );

    const sweep1 = await runDemandStaleSweep();
    assert.ok(sweep1.notified >= 1);
    const rows = await dbQuery(
      "SELECT dedupe_key FROM notifications WHERE business_id = $1 AND kind = 'product_demand' AND payload->>'demandId' = $2",
      [owner.businessId, String(staleId)],
    );
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.dedupe_key, /demand\.stale/);

    // Same-day rerun dedupes.
    const sweep2 = await runDemandStaleSweep();
    const rows2 = await dbQuery(
      "SELECT id FROM notifications WHERE business_id = $1 AND kind = 'product_demand' AND payload->>'demandId' = $2",
      [owner.businessId, String(staleId)],
    );
    assert.equal(rows2.length, 1, "per-day dedupe on stale reminders");
    assert.ok(sweep2.notified >= 0);
  });
});

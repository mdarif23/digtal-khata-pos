/**
 * Product Demand Tracker — Phase 1 (quick demand recording).
 *
 * Replicates the EXACT call sequence a cashier/owner will perform against
 * the real HTTP app: record requests from "the POS", re-record the same
 * product with messy spellings, watch aggregation + levels, walk the
 * status machine, replay a double-submitted client token, fire concurrent
 * same-name requests, and verify availability classification against real
 * catalog/stock. Plus business isolation (foreign demand = 404).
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

describe("demand tracker phase 1 — quick demand recording", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pgClient: import("pg").Client | null = null;
  let owner: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let other: OwnerCtx = { token: "", businessId: 0, userId: 0, email: "" };
  let mainLocationId = 0;
  let secondLocationId = 0;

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

    owner = await createOwnerCtx(baseUrl, `Demand P1 owner ${Date.now()}`);
    other = await createOwnerCtx(baseUrl, `Demand P1 other ${Date.now()}`);

    const rows = await dbQuery(
      "SELECT id FROM locations WHERE business_id = $1 ORDER BY id",
      [owner.businessId],
    );
    assert.ok(rows.length >= 1, "owner business must have a default location");
    mainLocationId = rows[0]!.id;
    const loc = await api(owner, "POST", "/api/locations", { name: "Back Office" });
    assert.equal(loc.status, 201, JSON.stringify(loc.body));
    secondLocationId = (loc.body as { data: { id: number } }).data.id;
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

  /** Record a request the way the POS quick-request dialog does. */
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

  const demandOf = (res: { body: any }) => res.body.data.demand;
  const availabilityOf = (res: { body: any }) => res.body.data.availability;

  // -----------------------------------------------------------------------
  // 1. First request (name only) — the 5-second cashier flow
  // -----------------------------------------------------------------------
  it("records a name-only request and creates a new demand at level 'new'", async () => {
    const res = await recordRequest({ name: "Scientific Calculator" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const demand = demandOf(res);
    assert.equal(demand.name, "Scientific Calculator");
    assert.equal(demand.status, "new");
    assert.equal(demand.level, "new");
    assert.equal(demand.requestCount, 1);
    assert.equal(demand.uniqueCustomerCount, 0);
    assert.equal(demand.anonymousRequestCount, 1);
    assert.equal(demand.totalRequestedQuantity, 1);
    assert.equal(demand.availabilityClass, "catalog_missing");
    assert.equal(res.body.data.aggregated, false);
    assert.equal(res.body.data.replayed, false);
    // Status history got its opening row.
    const history = await dbQuery(
      "SELECT to_status, changed_by FROM product_demand_status_history WHERE demand_id = $1 ORDER BY id",
      [demand.id],
    );
    assert.equal(history.length, 1);
    assert.equal(history[0]!.to_status, "new");
    assert.equal(history[0]!.changed_by, owner.userId);
  });

  // -----------------------------------------------------------------------
  // 2. Repeat + messy spellings aggregate into the SAME demand
  // -----------------------------------------------------------------------
  it("aggregates repeat requests with case/whitespace/punctuation variants", async () => {
    const second = await recordRequest({
      name: "Scientific   CALCULATOR",
      quantity: 2,
      notes: "student asked for the fx-991EX",
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.data.aggregated, true);
    assert.equal(demandOf(second).requestCount, 2);
    assert.equal(demandOf(second).level, "potential"); // default potential threshold = 2
    assert.equal(demandOf(second).totalRequestedQuantity, 3);

    const punctuated = await recordRequest({ name: "Scientific-Calculator!!" });
    assert.equal(punctuated.status, 201);
    assert.equal(demandOf(punctuated).id, demandOf(second).id, "same normalized key");
    assert.equal(demandOf(punctuated).requestCount, 3);
    assert.equal(demandOf(punctuated).level, "high"); // default high threshold = 3
    // Requests preserved individually — history is never rewritten.
    const requests = await dbQuery(
      "SELECT id FROM product_demand_requests WHERE demand_id = $1",
      [demandOf(punctuated).id],
    );
    assert.equal(requests.length, 3);
  });

  // -----------------------------------------------------------------------
  // 3. Different models stay SEPARATE (no auto-merge of near-matches)
  // -----------------------------------------------------------------------
  it("keeps a differently-named product separate and returns it as a fuzzy suggestion instead", async () => {
    const res = await recordRequest({ name: "Casio Scientific Calculator", modelSpec: "fx-991EX" });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.aggregated, false, "near-match must NOT auto-merge");
    // …but the near-match shows up as a suggestion for the cashier.
    const suggestions = res.body.data.suggestions as { name: string; score: number }[];
    assert.ok(
      suggestions.some((s) => s.name === "Scientific Calculator"),
      `expected the original demand as a suggestion, got ${JSON.stringify(suggestions)}`,
    );
  });

  // -----------------------------------------------------------------------
  // 4. Very-high threshold
  // -----------------------------------------------------------------------
  it("reaches 'very_high' at the default threshold of 5 requests", async () => {
    for (let i = 0; i < 2; i += 1) {
      const res = await recordRequest({ name: "scientific calculator" });
      assert.equal(res.status, 201);
    }
    const check = await recordRequest({ name: "Scientific Calculator" });
    const demand = demandOf(check);
    assert.equal(demand.requestCount, 6);
    assert.equal(demand.level, "very_high");
  });

  // -----------------------------------------------------------------------
  // 5. Status machine: valid walk + invalid transition rejection
  // -----------------------------------------------------------------------
  it("walks new → under_review → approved and rejects invalid jumps", async () => {
    const create = await recordRequest({ name: "Geometry Box Deluxe" });
    const demandId = demandOf(create).id as number;

    const review = await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "under_review",
      reason: "checking supplier prices",
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    const approve = await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "approved",
    });
    assert.equal(approve.status, 200);

    // Invalid: approved → available must NOT jump over ordered/received.
    const invalid = await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "available",
    });
    assert.equal(invalid.status, 400);

    const history = await dbQuery(
      "SELECT from_status, to_status, reason FROM product_demand_status_history WHERE demand_id = $1 ORDER BY id",
      [demandId],
    );
    assert.deepEqual(
      history.map((h) => h.to_status),
      ["new", "under_review", "approved"],
    );
    assert.equal(history[1]!.reason, "checking supplier prices");
  });

  // -----------------------------------------------------------------------
  // 6. Dismiss → fresh customer interest re-opens the demand
  // -----------------------------------------------------------------------
  it("re-opens a dismissed demand when a new customer asks again", async () => {
    const create = await recordRequest({ name: "Whiteboard Marker Set" });
    const demandId = demandOf(create).id as number;
    const dismiss = await api(owner, "PATCH", `/api/product-demands/${demandId}/status`, {
      status: "dismissed",
      reason: "not stocking seasonal items",
    });
    assert.equal(dismiss.status, 200);
    const again = await recordRequest({ name: "Whiteboard Marker Set" });
    assert.equal(again.status, 201);
    assert.equal(demandOf(again).id, demandId);
    assert.equal(demandOf(again).status, "new");
    assert.equal(demandOf(again).requestCount, 2);
  });

  // -----------------------------------------------------------------------
  // 7. Duplicate submission — client token replay returns the original
  // -----------------------------------------------------------------------
  it("returns the original request when the same client token is replayed", async () => {
    const token = crypto.randomUUID();
    const first = await recordRequest({
      name: "A4 Copier Paper",
      quantity: 5,
      clientToken: token,
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.data.replayed, false);
    const second = await recordRequest({
      name: "A4 Copier Paper",
      quantity: 5,
      clientToken: token,
    });
    assert.equal(second.status, 201);
    assert.equal(second.body.data.replayed, true);
    assert.equal(second.body.data.request.id, first.body.data.request.id);
    assert.equal(demandOf(second).requestCount, 1, "replay must not add a request");
    const rows = await dbQuery(
      "SELECT COUNT(*)::int AS n FROM product_demand_requests WHERE client_token = $1",
      [token],
    );
    assert.equal(rows[0]!.n, 1);
  });

  // -----------------------------------------------------------------------
  // 8. Concurrent same-name requests aggregate behind the upsert lock
  // -----------------------------------------------------------------------
  it("handles concurrent same-name requests — one demand, every request kept", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        recordRequest({ name: "Glue Stick 40g", quantity: i + 1 }),
      ),
    );
    for (const res of results) {
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    const demandIds = new Set(results.map((r) => demandOf(r).id));
    assert.equal(demandIds.size, 1, "all concurrent recorders must land on ONE demand");
    const demandId = demandOf(results[0]!).id as number;
    // Each caller's response is its own commit-time snapshot; the FINAL
    // state lives in the database — read it back.
    const [final] = await dbQuery(
      "SELECT request_count, total_requested_quantity FROM product_demands WHERE id = $1",
      [demandId],
    );
    assert.equal(Number(final.request_count), 5);
    assert.equal(Number(final.total_requested_quantity), 15);
    const rows = await dbQuery(
      "SELECT COUNT(*)::int AS n FROM product_demand_requests WHERE demand_id = $1",
      [demandId],
    );
    assert.equal(rows[0]!.n, 5);
  });

  // -----------------------------------------------------------------------
  // 9. Availability classification against real catalog + stock
  // -----------------------------------------------------------------------
  async function makeProduct(name: string, sku: string, openingQuantity: number) {
    const rows = await dbQuery(
      "SELECT id FROM units WHERE business_id = $1 ORDER BY id LIMIT 1",
      [owner.businessId],
    );
    const unitId = rows[0]!.id;
    // Opening stock > 0 uses source "opening" (batch + quantity); a
    // zero-stock catalog registration uses source "purchase" (the
    // "register for future purchase" path — quantity forced to 0 server-
    // side; batch/price/expiry are still required variant fields).
    const opening = openingQuantity > 0;
    const product = await api(owner, "POST", "/api/product", {
      name,
      categoryId: null,
      brandId: null,
      unitId,
      description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: "none",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: opening ? "opening" : "purchase",
      variants: [
        {
          sku,
          barcode: null,
          sellingPrice: 100,
          alertQuantity: 5,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: `P1-${sku}`,
          purchasePrice: 50,
          quantity: opening ? openingQuantity : 0,
          expiryDate: null,
        },
      ],
    });
    assert.equal(product.status, 201, JSON.stringify(product.body));
    return product;
  }

  it("classifies catalog_missing before any product exists", async () => {
    const res = await recordRequest({ name: "Zebra Totally Unknown Item 9000" });
    assert.equal(availabilityOf(res).class, "catalog_missing");
    assert.equal(availabilityOf(res).matched, null);
  });

  it("classifies in_stock_here, out_of_stock_here, unavailable_here and inactive", async () => {
    // In stock at the requesting location (opening stock lands on the
    // business default location, where these requests are recorded).
    await makeProduct("Doming Ink Blue 50ml", "DOM-INK-BLUE", 100);
    const inStock = await recordRequest({ name: "Doming Ink Blue 50ml" });
    assert.equal(availabilityOf(inStock).class, "in_stock_here");
    assert.ok((availabilityOf(inStock).matched?.quantityHere ?? 0) > 0);

    // Exists but zero stock at this location.
    await makeProduct("Glitter Tape Gold", "GLT-TAPE-GOLD", 0);
    const outOfStock = await recordRequest({ name: "Glitter Tape Gold" });
    assert.equal(availabilityOf(outOfStock).class, "out_of_stock_here");

    // Stock only at ANOTHER location → unavailable_here from Main Store.
    await makeProduct("Craft Scissors Premium", "CRF-SCISSOR-PRE", 0);
    const variantRows = await dbQuery(
      // Sku is unique per business — scope it (the suite DB is shared
      // across runs and older businesses may hold the same sku).
      "SELECT id FROM product_variants WHERE sku = $1 AND business_id = $2",
      ["CRF-SCISSOR-PRE", owner.businessId],
    );
    await pgClient!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity)
       VALUES ($1, $2, $3, 25) ON CONFLICT DO NOTHING`,
      [owner.businessId, variantRows[0]!.id, secondLocationId],
    );
    const elsewhere = await recordRequest({ name: "Craft Scissors Premium" });
    assert.equal(availabilityOf(elsewhere).class, "unavailable_here");
    // …but from the second location it IS in stock there.
    const fromThere = await recordRequest(
      { name: "Craft Scissors Premium" },
      secondLocationId,
    );
    assert.equal(availabilityOf(fromThere).class, "in_stock_here");

    // Inactive product.
    await makeProduct("Retired Diary 2024", "RET-DIARY-2024", 50);
    const variantRows2 = await dbQuery(
      "SELECT id FROM product_variants WHERE sku = $1 AND business_id = $2",
      ["RET-DIARY-2024", owner.businessId],
    );
    await pgClient!.query("UPDATE product_variants SET status = 'inactive' WHERE id = $1", [
      variantRows2[0]!.id,
    ]);
    const inactive = await recordRequest({ name: "Retired Diary 2024" });
    assert.equal(availabilityOf(inactive).class, "inactive");
  });

  // -----------------------------------------------------------------------
  // 10. Customer-linked request + unique-customer metric
  // -----------------------------------------------------------------------
  it("counts unique customers separately from anonymous walk-ins", async () => {
    const customer = await api(owner, "POST", "/api/customers", {
      name: "Rahim Uddin",
      phone: "01711000001",
    });
    assert.equal(customer.status, 201);
    const customerId = (customer.body as { id: number }).id;

    const first = await recordRequest({
      name: "Art Pencil HB Pack",
      customerId,
      interestStatus: "wants_notification",
    });
    assert.equal(first.status, 201);
    assert.equal(demandOf(first).uniqueCustomerCount, 1);
    assert.equal(demandOf(first).anonymousRequestCount, 0);
    assert.equal(demandOf(first).confirmedInterestCount, 1);

    const anonymous = await recordRequest({ name: "Art Pencil HB Pack" });
    assert.equal(demandOf(anonymous).uniqueCustomerCount, 1);
    assert.equal(demandOf(anonymous).anonymousRequestCount, 1);
  });

  // -----------------------------------------------------------------------
  // 11. Suggest endpoint — POS autocomplete over previously requested names
  // -----------------------------------------------------------------------
  it("suggests previously requested names for the POS dialog", async () => {
    const res = await api(owner, "GET", "/api/product-demands/suggest?q=scientific");
    assert.equal(res.status, 200);
    const suggestions = res.body.data as { name: string; requestCount: number }[];
    assert.ok(suggestions.length >= 1);
    assert.ok(suggestions.some((s) => s.name === "Scientific Calculator"));
    // Too-short queries are rejected by contract.
    const short = await api(owner, "GET", "/api/product-demands/suggest?q=s");
    assert.equal(short.status, 400);
  });

  // -----------------------------------------------------------------------
  // 12. List endpoint — pagination meta, filters, sorting
  // -----------------------------------------------------------------------
  it("lists demands with server-side pagination, filtering and sorting", async () => {
    const list = await api(
      owner,
      "GET",
      "/api/product-demands?page=1&pageSize=5&sortBy=request_count",
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.meta.page, 1);
    assert.equal(list.body.meta.pageSize, 5);
    assert.ok(list.body.meta.total >= 8, "at least the demands created above");
    const rows = list.body.data as {
      name: string;
      requestCount: number;
      level: string;
    }[];
    assert.ok(rows.length <= 5);
    for (let i = 1; i < rows.length; i += 1) {
      assert.ok(
        rows[i - 1]!.requestCount >= rows[i]!.requestCount,
        "sorted by request_count descending",
      );
    }

    const filtered = await api(
      owner,
      "GET",
      "/api/product-demands?status=approved&search=Geometry",
    );
    assert.equal(filtered.status, 200);
    const filteredRows = filtered.body.data as { name: string; status: string }[];
    assert.equal(filteredRows.length, 1);
    assert.equal(filteredRows[0]!.name, "Geometry Box Deluxe");
    assert.equal(filteredRows[0]!.status, "approved");
  });

  // -----------------------------------------------------------------------
  // 13. Business isolation — the other business sees nothing
  // -----------------------------------------------------------------------
  it("isolates demands per business (foreign demand = 404, foreign rows invisible)", async () => {
    const mine = await api(owner, "GET", "/api/product-demands?pageSize=100");
    const otherList = await api(other, "GET", "/api/product-demands?pageSize=100");
    assert.equal(otherList.body.meta.total, 0, "other business starts empty");
    const myIds = (mine.body.data as { id: number }[]).map((r) => r.id);
    assert.ok(myIds.length > 0);

    const patch = await api(
      other,
      "PATCH",
      `/api/product-demands/${myIds[0]}/status`,
      { status: "rejected" },
    );
    assert.equal(patch.status, 404, "foreign demand reads as missing");
  });

  // -----------------------------------------------------------------------
  // 14. Validation enforced
  // -----------------------------------------------------------------------
  it("rejects invalid requests (blank name, zero quantity, bad token)", async () => {
    const noName = await recordRequest({ name: "   " });
    assert.equal(noName.status, 400);
    const zeroQty = await recordRequest({ name: "Valid Name", quantity: 0 });
    assert.equal(zeroQty.status, 400);
    const badToken = await recordRequest({
      name: "Valid Name",
      clientToken: "not-a-uuid",
    });
    assert.equal(badToken.status, 400);
  });
});

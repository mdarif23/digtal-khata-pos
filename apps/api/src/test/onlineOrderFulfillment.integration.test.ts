/**
 * Online order management & fulfillment (module two) integration tests:
 * workflow transitions, packaging, shipping, delivery with COD collection,
 * order timeline, return states and tenant isolation.
 * Double-guarded like the other suites.
 *
 * Plain `npm test` NEVER runs this file.
 */
import {catalog as webhookCatalog} from "../modules/webhooks/catalog.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";
import { createSale } from "../modules/sales/sales.service.js";
import {
  confirmOnlineOrder,
  createOnlineOrder,
} from "../modules/commerce/orders.service.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("online order fulfillment integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pg: import("pg").Client | null = null;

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
    await ensureTestTrial(client);
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server?.close();
    await pg?.end();
    pg = null;
  });

  let counter = 0;
  const uniqueEmail = () =>
    `oful-${Date.now()}-${(counter += 1)}@example.test`;

  interface Ctx {
    token: string;
    businessId: number;
    userId: number;
    email: string;
  }

  async function api(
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

  async function createOwnerCtx(businessName: string): Promise<Ctx> {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Fulfillment Test",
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
    return {
      token: loginBody.accessToken,
      businessId: bizBody.business.id,
      userId: loginBody.user.id,
      email,
    };
  }

  async function seedVariant(
    businessId: number,
    qty: number,
  ): Promise<number> {
    counter += 1;
    const location = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status,
         shipping_weight_kg, packaging_instructions, handling_instructions, is_fragile)
       VALUES ($1, $2, 'physical', 'batch', 'active', 2.5, 'Bubble-wrap the unit', 'Keep upright', true)
       RETURNING id`,
      [businessId, `OF Product ${counter}`],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 200, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `OFSKU-${counter}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, location.id, qty],
    );
    await pg!.query(
      `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining)
       VALUES ($1, $2, $3, $4, 120, $5, $5)`,
      [businessId, variant.rows[0]!.id, location.id, `OFB-${counter}`, qty],
    );
    return variant.rows[0]!.id as number;
  }

  const ordersPath = (bizId: number) =>
    `/api/businesses/${bizId}/orders`;

  async function saleRow(businessId: number, saleId: number) {
    const r = await pg!.query(
      "SELECT status, payment_status, fulfillment_status, due_amount FROM sales WHERE id = $1 AND business_id = $2",
      [saleId, businessId],
    );
    return r.rows[0] as
      | {
          status: string;
          payment_status: string;
          fulfillment_status: string;
          due_amount: string;
        }
      | undefined;
  }

  async function createCodOrder(
    owner: Ctx,
    variantId: number,
    tag: string,
  ): Promise<number> {
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: `EXT-${tag}`,
      locationId: null,
      customer: {
        name: "COD Buyer",
        phone: "01700000001",
        address: "12/A Test Road",
      },
      shippingName: "COD Buyer",
      shippingPhone: "01700000001",
      shippingAddress: "12/A Test Road",
      shippingCity: "Dhaka",
      shippingArea: "Banani",
      deliveryInstructions: "Call before delivery",
      lines: [{ variantId, quantity: 2 }],
      idempotencyKey: `order-${Date.now()}-${tag}`,
      paymentMethod: "cod",
    });
    assert.equal(order.duplicated, false);
    return order.saleId;
  }

  it("moves complete live reservations atomically before fulfillment", async () => {
    const owner = await createOwnerCtx("Fulfillment location change");
    await selectTestBillingPlan(pg!, owner.businessId, { multiLocation: true });
    const variantId = await seedVariant(owner.businessId, 10);
    const orderId = await createCodOrder(owner, variantId, "reroute");
    const { rows: [source] } = await pg!.query("SELECT location_id FROM sales WHERE id = $1", [orderId]);
    const destination = await api(owner, "POST", "/api/locations", { name: "Shipping warehouse", locationType: "fulfillment_center" });
    assert.equal(destination.status, 201, JSON.stringify(destination.body));
    const locationId = destination.body.data.id;
    const path = `${ordersPath(owner.businessId)}/${orderId}/fulfillment-location`;
    assert.equal((await api(owner, "PATCH", path, { locationId, expectedSourceId: source.location_id })).status, 409);
    await pg!.query(`INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
      VALUES ($1, $2, $3, 5, 0)`, [owner.businessId, variantId, locationId]);
    await pg!.query(`INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price,
      quantity_received, quantity_remaining) VALUES ($1, $2, $3, 'Reroute bin', 120, 5, 5)`, [owner.businessId, variantId, locationId]);
    const choices = await api(owner, "GET", path);
    assert.equal(choices.status, 200, JSON.stringify(choices.body));
    assert.ok(choices.body.data.locations.some((location: { id: number }) => location.id === locationId));
    const moved = await api(owner, "PATCH", path, { locationId, expectedSourceId: source.location_id });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const { rows: holds } = await pg!.query(`SELECT location_id, status, quantity FROM inventory_reservations
      WHERE sale_id = $1 ORDER BY id`, [orderId]);
    assert.deepEqual(holds, [{ location_id: source.location_id, status: "released", quantity: 2 },
      { location_id: locationId, status: "active", quantity: 2 }]);
    const { rows: balances } = await pg!.query(`SELECT quantity, reserved_quantity FROM inventory_stock
      WHERE business_id = $1 AND variant_id = $2 ORDER BY location_id`, [owner.businessId, variantId]);
    assert.deepEqual(balances.map((row) => [Number(row.quantity), Number(row.reserved_quantity)]), [[10, 0], [5, 2]]);
  });

  it("runs the full COD workflow: create → confirm(unpaid) → process → pack → ready → ship → deliver(collect)", async () => {
    const owner = await createOwnerCtx("Fulfillment Flow Co");
    await pg!.query(`insert into webhook_endpoints(business_id,url,events,"secretEncrypted") values($1,'http://127.0.0.1:9/test',$2,'{}')`,[owner.businessId,webhookCatalog.map(x=>x[0])]);
    const variantId = await seedVariant(owner.businessId, 10);

    // --- create with shipping snapshot + timeline
    const saleId = await createCodOrder(owner, variantId, "flow");
    const created = (await pg!.query(
      "SELECT shipping_name, shipping_city, delivery_instructions, payment_status, fulfillment_status FROM sales WHERE id = $1",
      [saleId],
    )).rows[0] as any;
    assert.equal(created.shipping_name, "COD Buyer");
    assert.equal(created.shipping_city, "Dhaka");
    assert.equal(created.delivery_instructions, "Call before delivery");
    assert.equal(created.payment_status, "unpaid");

    let timeline = (
      await api(owner, "GET", `${ordersPath(owner.businessId)}/${saleId}/timeline`)
    ).body.data as any[];
    assert.equal(timeline[0]!.eventType, "created");
    assert.equal(timeline[0]!.actorType, "integration");

    // --- COD confirm: stock consumed, sale stays UNPAID
    await confirmOnlineOrder(owner.businessId, saleId, { paymentMode: "cod" });
    let sale = await saleRow(owner.businessId, saleId);
    assert.equal(sale!.status, "completed");
    assert.equal(sale!.payment_status, "unpaid", "COD confirm must not mark paid");
    assert.equal(sale!.fulfillment_status, "confirmed");
    assert.ok(Number(sale!.due_amount) > 0);

    // --- start processing
    const proc = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/start-processing`,
    );
    assert.equal(proc.status, 200);
    assert.equal((await saleRow(owner.businessId, saleId))!.fulfillment_status, "processing");

    // --- packaging defaults from the product
    const defaults = (
      await api(
        owner,
        "GET",
        `${ordersPath(owner.businessId)}/${saleId}/packaging-defaults`,
      )
    ).body.data as any;
    assert.equal(defaults.totalWeightKg, 5); // 2.5 kg × qty 2
    assert.equal(defaults.isFragile, true);
    assert.deepEqual(defaults.packagingInstructions, ["Bubble-wrap the unit"]);

    // --- packages
    const pkg = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/packages`,
      { packageType: "box", weightKg: 5.2, packingCost: 40, materialsNote: "2 boxes" },
    );
    assert.equal(pkg.status, 201);
    assert.equal(pkg.body.data.packageNo, 1);

    // --- ready-to-ship (packages exist)
    const rts = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/ready-to-ship`,
    );
    assert.equal(rts.status, 200);
    assert.equal((await saleRow(owner.businessId, saleId))!.fulfillment_status, "ready_to_ship");

    // --- ship validation: missing courier → 400
    const badShip = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/ship`,
      { trackingNumber: "TRK-1" },
    );
    assert.equal(badShip.status, 400);

    // --- ship
    const ship = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/ship`,
      {
        courierName: "Steadfast",
        courierService: "Same day",
        trackingNumber: "STF-778899",
        shippingCost: 130,
      },
    );
    assert.equal(ship.status, 200);
    sale = await saleRow(owner.businessId, saleId);
    assert.equal(sale!.fulfillment_status, "shipped");
    assert.equal(sale!.payment_status, "unpaid", "shipping must not mark COD paid");
    const shipment = (await pg!.query(
      "SELECT courier_name, tracking_number, shipping_cost, status FROM sale_shipments WHERE sale_id = $1",
      [saleId],
    )).rows[0] as any;
    assert.equal(shipment.courier_name, "Steadfast");
    assert.equal(shipment.tracking_number, "STF-778899");
    assert.equal(Number(shipment.shipping_cost), 130);
    assert.equal(shipment.status, "in_transit");

    // --- deliver + COD collection → ledger row + paid
    const deliver = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/deliver`,
      { codCollected: true, codMethod: "cash" },
    );
    assert.equal(deliver.status, 200);
    sale = await saleRow(owner.businessId, saleId);
    assert.equal(sale!.fulfillment_status, "delivered");
    assert.equal(sale!.payment_status, "paid");
    assert.equal(Number(sale!.due_amount), 0);
    const payment = (await pg!.query(
      "SELECT payment_method, amount, notes FROM sale_payments WHERE sale_id = $1",
      [saleId],
    )).rows[0] as any;
    assert.equal(payment.payment_method, "cash");
    assert.equal(Number(payment.amount), 400); // 200 × 2

    // --- timeline covers the whole workflow in order
    timeline = (
      await api(owner, "GET", `${ordersPath(owner.businessId)}/${saleId}/timeline`)
    ).body.data as any[];
    const eventTypes = timeline.map((e) => e.eventType);
    const notices=(await pg!.query("select event from webhook_deliveries where business_id=$1",[owner.businessId])).rows.map(r=>r.event);
    for(const event of ["order.created","order.confirmed","fulfillment.created","order.shipped","shipment.delivered","payment.succeeded","order.paid"])assert.ok(notices.includes(event),event+" missing from "+notices);
    assert.deepEqual(eventTypes, [
      "created",
      "confirmed",
      "processing",
      "package_added",
      "ready_to_ship",
      "courier_assigned",
      "shipped",
      "delivered",
      "payment_recorded",
    ]);
  });

  it("books Steadfast once, tracks delivery and returns through webhooks, and recovers uncertain bookings by invoice", async (t) => {
    const owner = await createOwnerCtx("Steadfast orders");
    const outsider = await createOwnerCtx("Other courier merchant");
    const path = ordersPath(owner.businessId);
    const variant = await seedVariant(owner.businessId, 12);
    const inventory = async () => (await pg!.query(
      "SELECT quantity, reserved_quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2",
      [owner.businessId, variant],
    )).rows[0];
    const payments = async (saleId: number) => (await pg!.query(
      "SELECT payment_method, amount FROM sale_payments WHERE business_id = $1 AND sale_id = $2 ORDER BY id",
      [owner.businessId, saleId],
    )).rows;
    const refundCount = async (saleId: number) => (await pg!.query(
      "SELECT 1 FROM sale_refunds WHERE business_id = $1 AND sale_id = $2", [owner.businessId, saleId],
    )).rowCount;
    const credentials = { apiKey: "test-merchant-api", secretKey: "test-merchant-secret" };
    assert.equal((await api(outsider, "PUT", `${path}/couriers/steadfast`, credentials)).status, 403);
    const connected = await api(owner, "PUT", `${path}/couriers/steadfast`, credentials);
    assert.equal(connected.status, 200, JSON.stringify(connected.body));
    assert.deepEqual(connected.body.data, { configured: true });
    const stored = (await pg!.query("SELECT credentials_encrypted FROM steadfast_courier_configs WHERE business_id = $1", [owner.businessId])).rows[0]!;
    assert.ok(stored.credentials_encrypted.cipherText);
    assert.doesNotMatch(JSON.stringify(stored), /test-merchant-(api|secret)/);
    const tokenPath = `${path}/couriers/steadfast/webhook-token`;
    assert.equal((await api(outsider, "POST", tokenPath)).status, 403);
    const firstToken = (await api(owner, "POST", tokenPath)).body.data.token;
    const issued = await api(owner, "POST", tokenPath);
    assert.equal(issued.status, 200);
    const { token, callbackPath } = issued.body.data;
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.notEqual(token, firstToken);
    const storedToken = (await pg!.query("SELECT webhook_token_hash FROM steadfast_courier_configs WHERE business_id = $1", [owner.businessId])).rows[0]!.webhook_token_hash;
    assert.match(storedToken, /^[a-f0-9]{64}$/);
    assert.notEqual(storedToken, token);
    const webhook = (event: Record<string, unknown>, bearer = token, target = callbackPath) => fetch(`${baseUrl}${target}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(event),
    });

    const makeReady = async (tag: string, paid = false) => {
      const saleId = await createCodOrder(owner, variant, tag);
      const order = `${path}/${saleId}`;
      if (paid) assert.equal((await api(owner, "POST", `${order}/mark-paid`, { method: "cash" })).status, 200);
      else await confirmOnlineOrder(owner.businessId, saleId);
      assert.equal((await api(owner, "POST", `${order}/couriers/steadfast/book`)).status, 409);
      assert.equal((await api(owner, "POST", `${order}/start-processing`)).status, 200);
      assert.equal((await api(owner, "POST", `${order}/packages`, { packageType: "box" })).status, 201);
      assert.equal((await api(owner, "POST", `${order}/ready-to-ship`)).status, 200);
      return { saleId, order, book: `${order}/couriers/steadfast/book`, refresh: `${order}/couriers/steadfast/refresh` };
    };
    const realFetch = globalThis.fetch;
    const invoices: string[] = [];
    const statusLookups: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "portal.packzy.com") return realFetch(input, options);
      const headers = new Headers(options?.headers);
      assert.equal(headers.get("Api-Key"), credentials.apiKey);
      assert.equal(headers.get("Secret-Key"), credentials.secretKey);
      if (url.pathname === "/api/v1/create_order") {
        assert.equal(options?.method, "POST");
        const payload = JSON.parse(String(options?.body));
        assert.match(payload.invoice, /^EZ-\d+-\d+-[a-f\d]{10}$/);
        assert.equal(payload.recipient_address, "12/A Test Road, Banani, Dhaka");
        assert.equal(payload.recipient_phone, "01700000001");
        assert.equal(payload.recipient_name, "COD Buyer");
        invoices.push(payload.invoice);
        if (invoices.length === 1) {
          assert.equal(payload.cod_amount, 400);
          return Response.json({ status: 200, consignment: { invoice: payload.invoice, consignment_id: 245787, tracking_code: "TRACK123", status: "in_review" } });
        }
        assert.equal(payload.cod_amount, 0);
        if (invoices.length === 3) {
          // The callback can reach ezPos before its booking request gets a response.
          assert.equal((await webhook({
            invoice: payload.invoice, consignment_id: 245789, status: "delivered", updated_at: "2026-09-11 08:00:13",
          })).status, 200);
          return Response.json({ status: 200, consignment: { invoice: payload.invoice, consignment_id: 245789, tracking_code: "RACE123", status: "in_review" } });
        }
        throw new Error("The connection dropped after the merchant accepted the parcel.");
      }
      statusLookups.push(url.pathname);
      if (url.pathname === "/api/v1/status_by_cid/245787") return Response.json({ status: 200, delivery_status: "delivered" });
      if (url.pathname === "/api/v1/status_with_return_status_by_cid/245788") {
        return Response.json({ status: 200, delivery_status: "cancelled_return_received" });
      }
      assert.equal(url.pathname, `/api/v1/status_by_invoice/${invoices[1]}`);
      return Response.json({ status: 200, delivery_status: "pending" });
    });

    const direct = await makeReady("steadfast-direct");
    assert.deepEqual(await inventory(), { quantity: 10, reserved_quantity: 0 });
    assert.deepEqual(await payments(direct.saleId), []);
    const uncertain = await makeReady("steadfast-uncertain", true);
    const bookings = await Promise.all([api(owner, "POST", direct.book), api(owner, "POST", direct.book)]);
    assert.ok(bookings.some((result) => result.status === 200));
    assert.ok(bookings.every((result) => result.status === 200 || result.status === 409));
    const booked = await api(owner, "POST", direct.book);
    assert.equal(booked.status, 200);
    assert.equal(invoices.length, 1);
    assert.equal(booked.body.data.courierConsignmentId, "245787");
    assert.equal(booked.body.data.trackingNumber, "TRACK123");
    assert.equal(booked.body.data.shipmentDate, null);
    assert.equal((await saleRow(owner.businessId, direct.saleId))!.fulfillment_status, "ready_to_ship");
    assert.equal((await api(owner, "PATCH", `${direct.order}/shipment`, { trackingNumber: "MANUAL" })).status, 409);
    assert.equal((await api(owner, "POST", `${direct.order}/deliver`)).status, 409);
    assert.equal((await api(owner, "POST", `${direct.order}/ship`, { bookedCourier: true })).status, 200);
    const overCollection = await api(owner, "POST", `${direct.order}/deliver`, { codCollected: true, codAmount: 401 });
    assert.equal(overCollection.status, 400, JSON.stringify(overCollection.body));
    assert.equal((await saleRow(owner.businessId, direct.saleId))!.fulfillment_status, "shipped");
    assert.deepEqual(await payments(direct.saleId), []);
    assert.equal((await api(owner, "POST", direct.refresh)).status, 200);
    assert.equal(statusLookups.length, 0);
    await pg!.query("UPDATE sale_shipments SET courier_checked_at = now() - interval '2 minutes' WHERE sale_id = $1", [direct.saleId]);
    const tracking = await api(owner, "POST", direct.refresh);
    assert.equal(tracking.status, 200);
    assert.equal(tracking.body.data.courierStatus, "delivered");
    assert.equal(statusLookups.length, 1);
    const sale = await saleRow(owner.businessId, direct.saleId);
    assert.equal(sale!.fulfillment_status, "shipped");
    assert.equal(sale!.payment_status, "unpaid");
    assert.equal(Number(sale!.due_amount), 400);
    const providerEvent = {
      notification_type: "delivery_status", invoice: invoices[0], consignment_id: 245787,
      status: "Delivered", updated_at: "2026-09-11 08:00:09", cod_amount: 400,
    };
    assert.equal((await webhook(providerEvent, firstToken)).status, 401);
    assert.equal((await webhook(providerEvent, token, callbackPath.replace(/\d+$/, String(outsider.businessId)))).status, 401);
    assert.equal((await webhook({ ...providerEvent, updated_at: "2026-02-30 08:00:09" })).status, 400);
    assert.equal((await webhook({ ...providerEvent, consignment_id: 999999 })).status, 200);
    assert.equal((await webhook({ ...providerEvent, status: "Delivered Approval Pending", updated_at: "2026-09-11 08:00:08" })).status, 200);
    assert.equal((await saleRow(owner.businessId, direct.saleId))!.fulfillment_status, "shipped");
    const deliveries = await Promise.all([webhook(providerEvent), webhook(providerEvent)]);
    assert.deepEqual(await Promise.all(deliveries.map((response) => response.json())), [{ status: "success" }, { status: "success" }]);
    assert.equal((await webhook({ ...providerEvent, status: "pending", updated_at: "2026-09-11T02:00:08Z" })).status, 200);
    const afterWebhook = await saleRow(owner.businessId, direct.saleId);
    assert.equal(afterWebhook!.fulfillment_status, "delivered");
    assert.equal(afterWebhook!.payment_status, "unpaid");
    assert.equal(Number(afterWebhook!.due_amount), 400);
    assert.deepEqual(await payments(direct.saleId), []);
    assert.deepEqual(await inventory(), { quantity: 8, reserved_quantity: 0 });
    const fulfillment = await api(owner, "GET", `${direct.order}/fulfillment`);
    assert.equal(fulfillment.body.data.steadfastWebhookConfigured, true);
    assert.equal(fulfillment.body.data.shipment.courierStatus, "delivered");
    assert.equal(fulfillment.body.data.shipment.courierStatusEventAt, "2026-09-11T02:00:09.000Z");
    assert.ok(!JSON.stringify(fulfillment.body).includes(token));
    const collectCod = { codCollected: true, codMethod: "cash" };
    assert.equal((await api(owner, "POST", `${direct.order}/deliver`, { ...collectCod, codAmount: 401 })).status, 400);
    const delivery = await api(owner, "POST", `${direct.order}/deliver`, collectCod);
    assert.equal(delivery.status, 200);
    assert.equal((await saleRow(owner.businessId, direct.saleId))!.payment_status, "paid");
    assert.equal((await api(owner, "POST", `${direct.order}/deliver`, collectCod)).status, 409);
    assert.deepEqual(await payments(direct.saleId), [{ payment_method: "cash", amount: "400.00" }]);
    assert.equal(Number((await saleRow(owner.businessId, direct.saleId))!.due_amount), 0);
    assert.deepEqual(await inventory(), { quantity: 8, reserved_quantity: 0 });
    const deliveredTimeline = (await api(owner, "GET", `${direct.order}/timeline`)).body.data as Array<{ eventType: string; actorLabel: string }>;
    assert.deepEqual(deliveredTimeline.filter((event) => event.eventType === "delivered").map((event) => event.actorLabel), ["Steadfast"]);
    assert.equal(deliveredTimeline.filter((event) => event.eventType === "payment_recorded").length, 1);

    assert.equal((await api(owner, "POST", uncertain.book)).status, 409);
    assert.equal((await api(owner, "POST", uncertain.book)).status, 409);
    assert.equal(invoices.length, 2);
    assert.equal((await api(owner, "POST", `${uncertain.order}/ship`, { courierName: "Other courier", trackingNumber: "TEST" })).status, 409);
    const recovered = await api(owner, "POST", uncertain.refresh);
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.data.courierBookingState, "booked");
    assert.equal(recovered.body.data.courierInvoice, invoices[1]);
    assert.equal(recovered.body.data.trackingNumber, null);
    assert.equal((await api(owner, "POST", uncertain.book)).status, 200);
    assert.equal(invoices.length, 2);
    const stockBeforeReturn = await inventory();
    const paymentsBeforeReturn = await payments(uncertain.saleId);
    const returnEvent = { ...providerEvent, invoice: invoices[1], consignment_id: "245788", status: "cancelled", cod_amount: 0 };
    assert.equal((await api(owner, "POST", `${uncertain.order}/ship`, { bookedCourier: true })).status, 200);
    assert.equal((await webhook({ ...returnEvent, return_status: "cancelled_return_proccessing" })).status, 200);
    assert.equal((await api(owner, "GET", `${uncertain.order}/fulfillment`)).body.data.shipment.status, "failed");
    assert.deepEqual(await inventory(), stockBeforeReturn);
    assert.deepEqual(await payments(uncertain.saleId), paymentsBeforeReturn);
    assert.equal(await refundCount(uncertain.saleId), 0);
    assert.equal((await api(owner, "POST", `/api/sold_products/refunds_all/${uncertain.saleId}`, {
      reason: "other", disposition: "restock", refundMethod: "cash",
    })).status, 409);
    const trackingUpdate = {
      notification_type: "tracking_update", invoice: invoices[1], consignment_id: 245788,
      tracking_message: "Parcel returned to merchant", updated_at: "2026-09-11 08:00:12", tracking_code: "RECOVERED",
    };
    assert.equal((await webhook(trackingUpdate)).status, 200);
    assert.equal((await webhook(trackingUpdate)).status, 200);
    assert.equal(statusLookups.filter((path) => path.includes("status_with_return_status")).length, 1);
    // Late progress cannot overwrite the already received return.
    assert.equal((await webhook({ ...returnEvent, status: "cancelled_return_rider_assigned", updated_at: "2026-09-11 08:00:10" })).status, 200);
    const returnSummary = (await api(owner, "GET", `${uncertain.order}/fulfillment`)).body.data.shipment;
    assert.equal(returnSummary.status, "failed");
    assert.equal(returnSummary.courierStatus, "cancelled");
    assert.equal(returnSummary.courierReturnStatus, "cancelled_return_received");
    assert.equal(returnSummary.trackingNumber, "RECOVERED");
    const returnedSale = await saleRow(owner.businessId, uncertain.saleId);
    assert.equal(returnedSale!.fulfillment_status, "shipped");
    assert.equal(returnedSale!.payment_status, "paid");
    assert.deepEqual(await inventory(), stockBeforeReturn);
    assert.deepEqual(await payments(uncertain.saleId), paymentsBeforeReturn);
    assert.equal(await refundCount(uncertain.saleId), 0);
    const { rows: [onlineItem] } = await pg!.query("SELECT id FROM sale_items WHERE sale_id = $1", [uncertain.saleId]);
    const request = {
      requestKey: randomUUID(), reason: "other", disposition: "damaged", refundMethod: "cash",
      quantities: [{ saleItemId: onlineItem.id, quantity: 1 }],
    };
    const returnPath = `${uncertain.order}/couriers/steadfast/return`;
    const partial = await api(owner, "POST", returnPath, request);
    assert.equal(partial.status, 201, JSON.stringify(partial.body));
    assert.equal(partial.body.data.payoutAmount, 200);
    assert.equal(partial.body.data.receivableReduction, 0);
    assert.equal((await saleRow(owner.businessId, uncertain.saleId))!.fulfillment_status, "partially_returned");
    assert.deepEqual(await inventory(), stockBeforeReturn);
    assert.equal((await api(owner, "POST", returnPath, request)).body.data.refundId, partial.body.data.refundId);
    assert.equal((await api(owner, "POST", returnPath, { ...request, disposition: "restock" })).status, 409);
    assert.equal((await api(owner, "GET", uncertain.order)).body.data.items[0].returnedQuantity, 1);
    const completedReturn = await api(owner, "POST", returnPath, { ...request, requestKey: randomUUID(), disposition: "restock" });
    assert.equal(completedReturn.status, 201, JSON.stringify(completedReturn.body));
    assert.equal(completedReturn.body.data.payoutAmount, 200);
    assert.equal(await refundCount(uncertain.saleId), 2);
    assert.deepEqual(await inventory(), { quantity: stockBeforeReturn.quantity + 1, reserved_quantity: 0 });
    assert.equal((await saleRow(owner.businessId, uncertain.saleId))!.fulfillment_status, "returned");

    const earlyDelivery = await makeReady("steadfast-delivered-before-booking-response", true);
    const confirmed = await api(owner, "POST", earlyDelivery.book);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.data.trackingNumber, "RACE123");
    assert.equal(confirmed.body.data.courierStatus, "delivered");
    assert.ok(confirmed.body.data.shipmentDate);
    assert.equal((await saleRow(owner.businessId, earlyDelivery.saleId))!.fulfillment_status, "delivered");
  });

  it("handles counter checkout deliveries through booking, staff confirmation, and verified COD delivery", async (t) => {
    const owner = await createOwnerCtx("Counter deliveries");
    const outsider = await createOwnerCtx("Other counter");
    const variantId = await seedVariant(owner.businessId, 12);
    const path = ordersPath(owner.businessId);
    const finance = await api(owner, "POST", "/api/finance/activation", {
      accounts: [{ name: "Cash Drawer", type: "cash", openingBalance: 100 }],
    });
    assert.equal(finance.status, 201, JSON.stringify(finance.body));
    await pg!.query("UPDATE businesses SET mode = 'physical_only' WHERE id = $1", [owner.businessId]);
    const [location] = (await pg!.query("SELECT id FROM locations WHERE business_id = $1 AND is_default", [owner.businessId])).rows;
    const [customer] = (await pg!.query("INSERT INTO customers (business_id, name) VALUES ($1, 'Counter customer') RETURNING id",
      [owner.businessId])).rows;
    const seedZone = async (businessId: number, active: boolean) => {
      const { rows: [storefront] } = await pg!.query(
        "INSERT INTO storefronts (business_id, name, subdomain, theme_id) VALUES ($1, 'Counter store', $2, 'fashion-aura') RETURNING id",
        [businessId, `counter-${businessId}-${active}`],
      );
      const { rows: [zone] } = await pg!.query(
        "INSERT INTO storefront_delivery_zones (storefront_id, name, areas, rate, free_threshold, is_active) VALUES ($1, 'Dhaka', '{Banani}', 60, 400, $2) RETURNING id",
        [storefront!.id, active],
      );
      return Number(zone!.id);
    };
    const zoneId = await seedZone(owner.businessId, true);
    const inactiveZone = await seedZone(owner.businessId, false);
    const foreignZone = await seedZone(outsider.businessId, true);
    const delivery = { zoneId, name: "Delivery Recipient", phone: "+880 (1700) 000001", address: "12/A Road, Banani, Dhaka", instructions: "Call first" };
    const base = {
      saleDate: new Date(), customerId: customer!.id, payments: [{ method: "cash" as const, amount: 200 }],
      discount: null, vatPercent: 0, items: [{ variantId, quantity: 1, unitPrice: 200, discount: null }],
    };
    const submit = (payload: object) => api(owner, "POST", "/api/sales", payload);
    const available = await api(owner, "GET", "/api/sales/delivery-zones");
    assert.equal(available.status, 200);
    assert.deepEqual(available.body.data.map((zone: { id: number }) => zone.id), [zoneId]);
    const quote = (id: number, quantity = 1) => api(owner, "POST", "/api/sales/quote", {
      deliveryZoneId: id, items: [{ variantId, quantity }],
    });
    const priced = await quote(zoneId);
    assert.equal(priced.body.data.deliveryFee, 60);
    assert.equal(priced.body.data.finalTotal, 260);
    const free = await quote(zoneId, 2);
    assert.equal(free.body.data.deliveryFee, 0);
    assert.equal(free.body.data.finalTotal, 400);
    assert.equal((await quote(inactiveZone)).status, 400);
    assert.equal((await quote(foreignZone)).status, 400);
    assert.equal((await submit({ ...base, delivery: { ...delivery, zoneId: foreignZone } })).status, 400);
    assert.equal((await submit({ ...base, delivery: { ...delivery, zoneId: undefined } })).status, 400);
    assert.equal((await submit({ ...base, delivery: { ...delivery, fee: 0 } })).status, 400);
    const bad = await submit({ ...base, delivery: { ...delivery, phone: "not-a-phone" } });
    assert.equal(bad.status, 400);
    const walkIn = await submit(base);
    assert.equal(walkIn.status, 201, JSON.stringify(walkIn.body));
    const walkInId = walkIn.body.data.sale.id;
    assert.equal(walkIn.body.data.receipt.deliveryFee, undefined);
    assert.equal((await api(owner, "GET", `${path}/${walkInId}`)).status, 404);
    assert.equal((await api(owner, "POST", `${path}/${walkInId}/start-processing`)).status, 400);

    const paidPayload = { ...base, customerId: null, delivery, payments: [{ method: "cash", amount: 260 }], idempotencyKey: `counter-delivery-${owner.businessId}-paid` };
    const paid = await submit(paidPayload);
    assert.equal(paid.status, 201, JSON.stringify(paid.body));
    const paidId = paid.body.data.sale.id;
    assert.equal(paid.body.data.receipt.counterDelivery, true);
    assert.equal(paid.body.data.receipt.deliveryFee, 60);
    assert.equal(paid.body.data.receipt.finalTotal, 260);
    assert.equal((await submit(paidPayload)).body.data.sale.id, paidId);
    assert.equal((await submit({ ...paidPayload, delivery: { ...delivery, address: "Changed shipping address" } })).status, 409);
    const due = await submit({ ...base, delivery, payments: [{ method: "cash", amount: 50 }, { method: "due", amount: 210 }] });
    assert.equal(due.status, 201, JSON.stringify(due.body));
    const dueId = due.body.data.sale.id;
    const offlineSale = (batchId?: number) => createSale(owner.businessId, location!.id, owner.userId, {
      ...base, items: base.items.map(item => batchId ? { ...item, batchId } : item),
      delivery: { ...delivery, zoneId: undefined }, payments: [{ method: "cash", amount: 50 }, { method: "due", amount: 150 }],
    }, null, { channel: "offline" });
    await assert.rejects(offlineSale(), { code: "OFFLINE_BATCH_REQUIRED" });
    const batch = await pg!.query(
      "SELECT id FROM inventory_batches WHERE business_id=$1 AND variant_id=$2 AND location_id=$3 AND quantity_remaining>0",
      [owner.businessId, variantId, location!.id],
    );
    assert.equal(batch.rowCount, 1);
    const offline = await offlineSale(batch.rows[0].id);
    await pg!.query("UPDATE storefront_delivery_zones SET rate = 75 WHERE id = $1", [zoneId]);
    assert.equal((await submit(paidPayload)).body.data.receipt.deliveryFee, 60);

    const filtered = await api(owner, "GET", `${path}?channel=counter_delivery`);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.deepEqual(new Set(filtered.body.orders.map(({ id }: { id: number }) => id)), new Set([paidId, dueId, offline.sale.id]));
    assert.equal((await api(owner, "GET", `${path}/summary?channel=counter_delivery`)).body.data.confirmed, 3);
    assert.equal((await saleRow(owner.businessId, dueId))?.payment_status, "partial");
    const saved = await api(owner, "GET", `${path}/${paidId}`);
    assert.equal(saved.body.data.channel, "pos");
    assert.equal(saved.body.data.shippingPhone, "01700000001");
    assert.equal(saved.body.data.shippingAddress, delivery.address);
    assert.equal(saved.body.data.deliveryFee, 60);
    assert.equal((await api(outsider, "GET", `${ordersPath(outsider.businessId)}/${paidId}`)).status, 404);

    const credentials = { apiKey: "test-counter-api", secretKey: "test-counter-secret" };
    assert.equal((await api(owner, "PUT", `${path}/couriers/steadfast`, credentials)).status, 200);
    const { token, callbackPath } = (await api(owner, "POST", `${path}/couriers/steadfast/webhook-token`)).body.data;
    const realFetch = globalThis.fetch;
    const expectations = [0, 210, 150];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "portal.packzy.com") return realFetch(input, options);
      assert.equal(url.pathname, "/api/v1/create_order");
      const payload = JSON.parse(String(options?.body));
      assert.equal(payload.recipient_name, delivery.name);
      assert.equal(payload.recipient_phone, "01700000001");
      assert.equal(payload.recipient_address, delivery.address);
      assert.equal(payload.note, delivery.instructions);
      assert.equal(payload.cod_amount, expectations.shift());
      return Response.json({ status: 200, consignment: {
        invoice: payload.invoice, consignment_id: 800 + expectations.length, tracking_code: `CTRACK${expectations.length}`, status: "in_review",
      } });
    });
    const fulfill = async (saleId: number) => {
      const order = `${path}/${saleId}`;
      assert.equal((await api(owner, "POST", `${order}/start-processing`)).status, 200);
      assert.equal((await api(owner, "POST", `${order}/packages`, { packageType: "box" })).status, 201);
      assert.equal((await api(owner, "POST", `${order}/ready-to-ship`)).status, 200);
      const booked = await api(owner, "POST", `${order}/couriers/steadfast/book`);
      assert.equal(booked.status, 200, JSON.stringify(booked.body));
      const voidAttempt = await api(owner, "POST", `/api/sales/${saleId}/cancel`, { reason: "Courier already booked" });
      assert.equal(voidAttempt.status, 409, JSON.stringify(voidAttempt.body));
      assert.equal((await api(owner, "POST", `${order}/ship`, { bookedCourier: true })).status, 200);
      return booked.body.data;
    };
    assert.equal((await fulfill(paidId)).trackingNumber, "CTRACK2");
    assert.equal((await api(owner, "POST", `${path}/${paidId}/deliver`)).status, 200);
    const booked = await fulfill(dueId);
    const delivered = await fetch(`${baseUrl}${callbackPath}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        notification_type: "delivery_status", invoice: booked.courierInvoice, consignment_id: booked.courierConsignmentId,
        status: "delivered", updated_at: new Date().toISOString(),
      }),
    });
    assert.equal(delivered.status, 200, await delivered.text());
    const received = await saleRow(owner.businessId, dueId);
    assert.equal(received?.fulfillment_status, "delivered");
    assert.equal(received?.payment_status, "partial");
    assert.equal(Number(received?.due_amount), 210);
    const collect = () => api(owner, "POST", `${path}/${dueId}/deliver`, { codCollected: true, codMethod: "cash" });
    assert.equal((await collect()).status, 200);
    assert.equal((await collect()).status, 409);
    const timeline = await api(owner, "GET", `${path}/${dueId}/timeline`);
    assert.equal(timeline.body.data[0].eventType, "counter_delivery_created");
    assert.equal(timeline.body.data.filter(({ eventType }: { eventType: string }) => eventType === "delivered").length, 1);
    const stock = (await pg!.query("SELECT quantity, reserved_quantity FROM inventory_stock WHERE variant_id = $1", [variantId])).rows[0]!;
    assert.equal(Number(stock.quantity), 8, "checkout consumes each item once");
    assert.equal(Number(stock.reserved_quantity), 0, "fulfillment must not reserve it again");
    const inTransit = await fulfill(offline.sale.id);
    const offlineOrder = `${path}/${offline.sale.id}`;
    const offlineReturnPath = `${offlineOrder}/couriers/steadfast/return`;
    const { rows: [offlineItem] } = await pg!.query("SELECT id FROM sale_items WHERE sale_id = $1", [offline.sale.id]);
    const offlineReturn = {
      requestKey: randomUUID(), reason: "other", disposition: "restock", refundMethod: "cash",
      quantities: [{ saleItemId: offlineItem.id, quantity: 1 }],
    };
    assert.equal((await api(owner, "POST", offlineReturnPath, offlineReturn)).status, 409);
    const failedCallback = await fetch(`${baseUrl}${callbackPath}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        notification_type: "delivery_status", invoice: inTransit.courierInvoice, consignment_id: inTransit.courierConsignmentId,
        status: "cancelled", cod_amount: 0, updated_at: new Date().toISOString(),
      }),
    });
    assert.equal(failedCallback.status, 200);
    assert.equal((await api(owner, "GET", `${offlineOrder}/fulfillment`)).body.data.shipment.status, "failed");
    const failedCollection = await api(owner, "POST", `${offlineOrder}/deliver`, { codCollected: true });
    assert.equal(failedCollection.status, 409, JSON.stringify(failedCollection.body));
    const failedSale = await saleRow(owner.businessId, offline.sale.id);
    assert.equal(failedSale?.fulfillment_status, "shipped");
    assert.equal(failedSale?.payment_status, "partial");
    assert.equal(Number(failedSale?.due_amount), 150);
    assert.deepEqual((await pg!.query("SELECT payment_method, amount FROM sale_payments WHERE sale_id = $1", [offline.sale.id])).rows,
      [{ payment_method: "cash", amount: "50.00" }]);
    assert.deepEqual((await pg!.query("SELECT quantity, reserved_quantity FROM inventory_stock WHERE variant_id = $1", [variantId])).rows[0], stock);
    const returnWebhook = (invoice: string, consignment: string, returnStatus: string) => fetch(`${baseUrl}${callbackPath}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        notification_type: "delivery_status", invoice, consignment_id: consignment,
        return_status: returnStatus, updated_at: new Date(Date.now() + 1000).toISOString(),
      }),
    });
    assert.equal((await returnWebhook(inTransit.courierInvoice, inTransit.courierConsignmentId, "cancelled_return_received")).status, 200);
    assert.equal((await api(owner, "POST", `${offlineOrder}/deliver`, { codCollected: true })).status, 409);
    const responses = await Promise.all([api(owner, "POST", offlineReturnPath, offlineReturn), api(owner, "POST", offlineReturnPath, offlineReturn)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
    const refund = responses[0]!.body.data;
    assert.equal(refund.refundTotal, 200);
    assert.equal(refund.receivableReduction, 150);
    assert.equal(refund.payoutAmount, 50);
    assert.equal(Number((await saleRow(owner.businessId, offline.sale.id))!.due_amount), 0);
    const journal = await pg!.query(`SELECT c.code, l.credit FROM journal_entry_lines l
      JOIN journal_entries j ON j.id = l.entry_id JOIN chart_of_accounts c ON c.id = l.account_id
      WHERE j.business_id = $1 AND j.source_type = 'sale_refund' AND j.source_id = $2`, [owner.businessId, refund.refundId]);
    assert.ok(journal.rows.some(({ code, credit }) => code === "1040" && Number(credit) === 150));
    assert.ok(journal.rows.some(({ code, credit }) => code.startsWith("1010") && Number(credit) === 50));
    assert.equal(Number((await pg!.query("SELECT quantity FROM inventory_stock WHERE variant_id = $1", [variantId])).rows[0].quantity), 9);

    assert.equal((await returnWebhook(booked.courierInvoice, booked.courierConsignmentId, "partial_delivered_return_received")).status, 200);
    const { rows: [codItem] } = await pg!.query("SELECT id FROM sale_items WHERE sale_id = $1", [dueId]);
    const credited = await api(owner, "POST", `${path}/${dueId}/couriers/steadfast/return`, {
      ...offlineReturn, requestKey: randomUUID(), refundMethod: "store_credit", quantities: [{ saleItemId: codItem.id, quantity: 1 }],
    });
    assert.equal(credited.status, 201, JSON.stringify(credited.body));
    assert.equal(credited.body.data.payoutAmount, 260);
    const payouts = "/api/finance/steadfast-payouts";
    const csv = `payout_reference,consignment_id,merchant_invoice,cod_bdt,fee_bdt,currency\nRETURNED-COD,${booked.courierConsignmentId},${booked.courierInvoice},210,5,BDT`;
    assert.equal((await api(owner, "POST", `${payouts}/imports`, { kind: "settlement", filename: "returned.csv", csv })).status, 201);
    const payoutId = (await api(owner, "GET", payouts)).body.rows[0].id;
    assert.equal((await api(owner, "GET", `${payouts}/${payoutId}`)).body.lines[0].matchStatus, "matched");
  });

  it("rejects invalid transitions and ready-to-ship without packages", async () => {
    const owner = await createOwnerCtx("Fulfillment Guard Co");
    const variantId = await seedVariant(owner.businessId, 5);
    const saleId = await createCodOrder(owner, variantId, "guard");
    await confirmOnlineOrder(owner.businessId, saleId, { paymentMode: "cod" });

    // Backward move: processing → confirmed is rejected.
    await api(owner, "POST", `${ordersPath(owner.businessId)}/${saleId}/start-processing`);
    const back = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/fulfillment`,
      { status: "confirmed" },
    );
    assert.equal(back.status, 409);

    // Ready-to-ship without any package is rejected.
    const saleId2 = await createCodOrder(owner, variantId, "guard2");
    await confirmOnlineOrder(owner.businessId, saleId2, { paymentMode: "cod" });
    const rts = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId2}/ready-to-ship`,
    );
    assert.equal(rts.status, 409);

    // Delivered is terminal.
    await api(owner, "POST", `${ordersPath(owner.businessId)}/${saleId}/deliver`);
    const after = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/deliver`,
    );
    assert.equal(after.status, 409);
  });

  it("mirrors refunds onto the fulfillment workflow (partial + full returns)", async () => {
    const owner = await createOwnerCtx("Fulfillment Return Co");
    const v1 = await seedVariant(owner.businessId, 5);
    const v2 = await seedVariant(owner.businessId, 5);

    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "woocommerce",
      integrationId: null,
      externalOrderId: "EXT-RET",
      locationId: null,
      customer: { name: "Return Buyer" },
      lines: [
        { variantId: v1, quantity: 1 },
        { variantId: v2, quantity: 1 },
      ],
      idempotencyKey: `order-${Date.now()}-ret`,
    });
    await confirmOnlineOrder(owner.businessId, order.saleId, { paymentMode: "cod" });
    await api(owner, "POST", `${ordersPath(owner.businessId)}/${order.saleId}/start-processing`);
    await api(owner, "POST", `${ordersPath(owner.businessId)}/${order.saleId}/deliver`);

    const items = (await pg!.query(
      "SELECT id, variant_id FROM sale_items WHERE sale_id = $1 ORDER BY id",
      [order.saleId],
    )).rows as { id: number; variant_id: number }[];
    assert.equal(items.length, 2);

    // Partial: refund the first line only (no restock — damaged disposition).
    const partial = await api(
      owner,
      "POST",
      `/api/sold_products/refund/${items[0]!.id}`,
      { reason: "damaged", disposition: "damaged" },
    );
    assert.equal(partial.status, 200);
    assert.equal(
      (await saleRow(owner.businessId, order.saleId))!.fulfillment_status,
      "partially_returned",
    );

    // Full: refund the rest — the order becomes returned (and cannot regress).
    const full = await api(
      owner,
      "POST",
      `/api/sold_products/refunds_all/${order.saleId}`,
      { reason: "customer_request", disposition: "inspection" },
    );
    assert.equal(full.status, 200);
    const finalRow = await saleRow(owner.businessId, order.saleId);
    assert.equal(finalRow!.fulfillment_status, "returned");
    assert.equal(finalRow!.status, "refunded");

    // Damaged items were NOT restocked; inspection disposition was not restocked either.
    const stock1 = (await pg!.query(
      "SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2",
      [v1, owner.businessId],
    )).rows[0] as any;
    assert.equal(stock1.quantity, 4); // 5 − 1 sold, damaged → no restock
    const stock2 = (await pg!.query(
      "SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2",
      [v2, owner.businessId],
    )).rows[0] as any;
    assert.equal(stock2.quantity, 4); // inspection → no automatic restock

    // Return events are on the timeline.
    const timeline = (
      await api(owner, "GET", `${ordersPath(owner.businessId)}/${order.saleId}/timeline`)
    ).body.data as any[];
    const types = timeline.map((e) => e.eventType);
    assert.ok(types.includes("partially_returned"));
    assert.equal(types[types.length - 1], "returned");
  });

  it("isolates orders, timeline and fulfillment per business", async () => {
    const ownerA = await createOwnerCtx("Fulfillment Iso A");
    const ownerB = await createOwnerCtx("Fulfillment Iso B");
    const variantId = await seedVariant(ownerA.businessId, 4);
    const saleId = await createCodOrder(ownerA, variantId, "iso");
    await confirmOnlineOrder(ownerA.businessId, saleId, { paymentMode: "cod" });

    const foreignOrder = await api(
      ownerB,
      "GET",
      `${ordersPath(ownerB.businessId)}/${saleId}`,
    );
    assert.equal(foreignOrder.status, 404);

    const foreignTimeline = await api(
      ownerB,
      "GET",
      `${ordersPath(ownerB.businessId)}/${saleId}/timeline`,
    );
    assert.equal(foreignTimeline.status, 404);

    const foreignAction = await api(
      ownerB,
      "POST",
      `${ordersPath(ownerB.businessId)}/${saleId}/start-processing`,
    );
    assert.equal(foreignAction.status, 404);
  });

  it("mark-paid records a ledger row and confirms an unpaid COD order", async () => {
    const owner = await createOwnerCtx("Fulfillment MarkPaid Co");
    const variantId = await seedVariant(owner.businessId, 4);
    const saleId = await createCodOrder(owner, variantId, "markpaid");

    const res = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/mark-paid`,
      { method: "bangla_qr", reference: "BQR-991" },
    );
    assert.equal(res.status, 200);
    const sale = await saleRow(owner.businessId, saleId);
    assert.equal(sale!.payment_status, "paid");
    assert.equal(sale!.fulfillment_status, "confirmed");
    const payment = (await pg!.query(
      "SELECT payment_method, reference FROM sale_payments WHERE sale_id = $1",
      [saleId],
    )).rows[0] as any;
    assert.equal(payment.payment_method, "bangla_qr");
    assert.equal(payment.reference, "BQR-991");

    // Double mark-paid is rejected (only pending orders).
    const again = await api(
      owner,
      "POST",
      `${ordersPath(owner.businessId)}/${saleId}/mark-paid`,
    );
    assert.equal(again.status, 409);
  });
});

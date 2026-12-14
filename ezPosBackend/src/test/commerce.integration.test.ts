/**
 * Phase 9.1 integration tests: unified online orders, stock reservations,
 * channel allocation, business modes — against a REAL PostgreSQL database.
 * The commerce service is exercised directly (its HTTP surface arrives in
 * Phase 9.2); mode changes go through the businesses API.
 * Double-guarded like the other suites.
 *
 * Plain `npm test` NEVER runs this file.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";
import {
  cancelOnlineOrder,
  confirmOnlineOrder,
  createOnlineOrder,
} from "../modules/commerce/orders.service.js";
import { runCommerceSweeps } from "../jobs/commerceJobs.js";
import { createOwnerCtx } from "./helpers/fixtures.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("commerce core integration", { skip: !runIntegration }, () => {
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
  // Owner/business fixtures come from the shared helpers (src/test/helpers).

  /**
   * Product with one variant + a stock row of `qty` at the business's
   * default location, via SQL (the storefront never uses the POS forms).
   */
  async function seedVariant(
    businessId: number,
    qty: number,
    trackingType = "none",
  ): Promise<number> {
    const location = (await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [businessId],
    )).rows[0] as { id: number } | undefined;
    assert.ok(location, "default location missing");
    const product = await pg!.query(
      `INSERT INTO products (business_id, name, product_type, tracking_type, status)
       VALUES ($1, $2, 'physical', $3, 'active') RETURNING id`,
      [businessId, `Product ${Date.now()}-${counter}`, trackingType],
    );
    const variant = await pg!.query(
      `INSERT INTO product_variants (business_id, product_id, sku, selling_price, is_default, status)
       VALUES ($1, $2, $3, 100, true, 'active') RETURNING id`,
      [businessId, product.rows[0]!.id, `SKU-${Date.now()}-${(counter += 1)}`],
    );
    await pg!.query(
      `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity, reserved_quantity)
       VALUES ($1, $2, $3, $4, 0)`,
      [businessId, variant.rows[0]!.id, location.id, qty],
    );
    if (trackingType === "batch") {
      // Batch-tracked products sell from batches (FIFO), mirroring the POS.
      await pg!.query(
        `INSERT INTO inventory_batches (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining)
         VALUES ($1, $2, $3, $4, 60, $5, $5)`,
        [businessId, variant.rows[0]!.id, location.id, `B-${Date.now()}`, qty],
      );
    }
    return variant.rows[0]!.id as number;
  }

  async function seedIntegration(
    businessId: number,
    locationId: number | null,
  ): Promise<number> {
    const result = await pg!.query(
      `INSERT INTO integrations (business_id, platform, name, location_id, status)
       VALUES ($1, 'custom_storefront', 'Test store', $2, 'connected') RETURNING id`,
      [businessId, locationId],
    );
    return result.rows[0]!.id as number;
  }

  async function stockRow(businessId: number, variantId: number) {
    const [row] = await pg!.query(
      "SELECT quantity, reserved_quantity FROM inventory_stock WHERE business_id = $1 AND variant_id = $2",
      [businessId, variantId],
    ).then((r) => r.rows as { quantity: number; reserved_quantity: number }[]);
    return row!;
  }

  it("creates a pending online order with an active reservation (idempotent)", async () => {
    const owner = await createOwnerCtx(baseUrl, "Commerce Order Co");
    const variantId = await seedVariant(owner.businessId, 10);
    const dupKey = `order-${Date.now()}-a`;

    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: "EXT-1",
      locationId: null,
      customer: { name: "Web Customer", phone: "+8801711223344" },
      lines: [{ variantId, quantity: 3 }],
      idempotencyKey: dupKey,
    });
    assert.equal(order.status, "pending");
    assert.equal(order.total, 300);

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock.quantity, 10); // not deducted yet
    assert.equal(stock.reserved_quantity, 3); // held

    const sale = await pg!.query(
      "SELECT status, channel, payment_status, customer_id, shipping_phone FROM sales WHERE id = $1",
      [order.saleId],
    );
    assert.equal(sale.rows[0]!.status, "pending");
    assert.equal(sale.rows[0]!.channel, "custom_storefront");
    assert.equal(sale.rows[0]!.payment_status, "unpaid");
    // Guest contact belongs to the order, while the sale remains anonymous in CRM.
    assert.equal(sale.rows[0]!.customer_id, null);
    assert.equal(sale.rows[0]!.shipping_phone, "+8801711223344");

    // Duplicate submission (same external order) returns the same sale.
    const duplicate = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: "EXT-1",
      locationId: null,
      customer: { name: "Web Customer" },
      lines: [{ variantId, quantity: 3 }],
      idempotencyKey: dupKey,
    });
    assert.equal(duplicate.duplicated, true);
    assert.equal(duplicate.saleId, order.saleId);
  });

  it("links repeat storefront orders to the authenticated shopper's customer", async () => {
    const owner = await createOwnerCtx(baseUrl, "Shopper Order Co");
    const variantId = await seedVariant(owner.businessId, 10);
    const storefront = await pg!.query(
      "INSERT INTO storefronts (business_id, name, subdomain, theme_id) VALUES ($1, 'Test store', $2, 'fixture') RETURNING id",
      [owner.businessId, `crm-shopper-${owner.businessId}`],
    );
    const shopper = await pg!.query(
      "INSERT INTO shoppers (business_id, storefront_id, email, password_hash, full_name) VALUES ($1, $2, 'shopper@example.invalid', 'fixture', 'Test Shopper') RETURNING id",
      [owner.businessId, storefront.rows[0].id],
    );
    const shopOrder = (suffix: string) => createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      locationId: null,
      shopperId: shopper.rows[0].id,
      customer: { name: "Shipping recipient", phone: "+8801711223344" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `crm-shopper-${owner.businessId}-${suffix}`,
    });
    const first = await shopOrder("first");
    const second = await shopOrder("second");
    const orders = await pg!.query(
      "SELECT customer_id FROM sales WHERE business_id=$1 AND id IN ($2, $3) ORDER BY id",
      [owner.businessId, first.saleId, second.saleId],
    );
    const mapping = await pg!.query(
      "SELECT customer_id FROM crm_shopper_links WHERE business_id=$1 AND shopper_id=$2",
      [owner.businessId, shopper.rows[0].id],
    );
    assert.equal(mapping.rows.length, 1);
    assert.deepEqual(orders.rows, [mapping.rows[0], mapping.rows[0]]);
  });

  it("confirms an order: FIFO consumption, movement, reservation confirmed", async () => {
    const owner = await createOwnerCtx(baseUrl, "Commerce Confirm Co");
    const variantId = await seedVariant(owner.businessId, 10, "batch");
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "woocommerce",
      integrationId: null,
      externalOrderId: "EXT-2",
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 4 }],
      idempotencyKey: `order-${Date.now()}-c`,
    });

    const confirmed = await confirmOnlineOrder(owner.businessId, order.saleId);
    assert.equal(confirmed.status, "completed");

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock.quantity, 6);
    assert.equal(stock.reserved_quantity, 0); // hold replaced by deduction

    const movement = await pg!.query(
      "SELECT movement_type, quantity, reference_id FROM inventory_movements WHERE reference_id = $1 AND movement_type = 'sale'",
      [order.saleId],
    );
    assert.equal(movement.rows.length, 1);
    assert.equal(movement.rows[0]!.quantity, 4);

    const reservation = await pg!.query(
      "SELECT status FROM inventory_reservations WHERE sale_id = $1",
      [order.saleId],
    );
    assert.equal(reservation.rows[0]!.status, "confirmed");

    const sale = await pg!.query(
      "SELECT status, payment_status, cost_check FROM sales WHERE id = $1",
      [order.saleId],
    ).catch(() => null);
    void sale;

    // Double confirmation is idempotent.
    const again = await confirmOnlineOrder(owner.businessId, order.saleId);
    assert.equal(again.duplicated, true);
    assert.equal((await stockRow(owner.businessId, variantId)).quantity, 6);
  });

  it("cancelling releases the reservation and restores availability", async () => {
    const owner = await createOwnerCtx(baseUrl, "Commerce Cancel Co");
    const variantId = await seedVariant(owner.businessId, 5);
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: "EXT-3",
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 2 }],
      idempotencyKey: `order-${Date.now()}-d`,
    });
    assert.equal((await stockRow(owner.businessId, variantId)).reserved_quantity, 2);

    await cancelOnlineOrder(owner.businessId, order.saleId);

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock.reserved_quantity, 0);
    assert.equal(stock.quantity, 5);
    const sale = await pg!.query("SELECT status FROM sales WHERE id = $1", [
      order.saleId,
    ]);
    assert.equal(sale.rows[0]!.status, "cancelled");
  });

  async function sharedShelf(name: string, quantity: number) {
    const owner = await createOwnerCtx(baseUrl, name);
    const businessId = owner.businessId;
    const variantId = await seedVariant(businessId, quantity, "batch");
    const {
      rows: [location],
    } = await pg!.query("SELECT location_id id FROM inventory_stock WHERE variant_id=$1", [variantId]);
    const locationId: number = location.id;
    const siteA = await seedIntegration(businessId, locationId);
    const siteB = await seedIntegration(businessId, locationId);
    const { createSale } = await import("../modules/sales/sales.service.js");
    const pos = () =>
      createSale(businessId, locationId, owner.userId, {
        saleDate: new Date(),
        customerId: null,
        discount: null,
        vatPercent: 0,
        items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
        payments: [{ method: "cash", amount: 100 }],
      });
    const buy = (integrationId: number, ref: string, qty = 1, variant = variantId) =>
      createOnlineOrder({
        businessId,
        integrationId,
        locationId,
        channel: "custom_storefront",
        customer: { name: "Sample buyer" },
        lines: [{ variantId: variant, quantity: qty }],
        idempotencyKey: ref,
        paymentMethod: "cod",
      });
    return { businessId, variantId, locationId, siteA, siteB, pos, buy };
  }

  it("preserves a newer site's reservation when staff revisit an expired COD order", async () => {
    const { businessId, variantId, siteA, siteB, buy } = await sharedShelf("Late COD", 1);
    const older = await buy(siteA, "older-cod");
    await pg!.query(
      "UPDATE inventory_reservations SET expires_at=now()-interval '1 minute' WHERE sale_id=$1",
      [older.saleId],
    );
    await runCommerceSweeps();
    const newer = await buy(siteB, "newer-cod");
    await assert.rejects(confirmOnlineOrder(businessId, older.saleId), { code: "ONLINE_STOCK_HELD" });
    assert.deepEqual(await stockRow(businessId, variantId), { quantity: 1, reserved_quantity: 1 });
    await confirmOnlineOrder(businessId, newer.saleId);
    assert.deepEqual(await stockRow(businessId, variantId), { quantity: 0, reserved_quantity: 0 });
  });

  it("does not treat expired stock as cover for a web hold at the counter", async () => {
    const { businessId, variantId, locationId, siteA, buy, pos } = await sharedShelf("Expired stock", 1);
    await pg!.query(
      "INSERT INTO inventory_batches(business_id,variant_id,location_id,batch_number,purchase_price,quantity_received,quantity_remaining,expiry_date) VALUES($1,$2,$3,'OLD',60,1,1,current_date-2)",
      [businessId, variantId, locationId],
    );
    await pg!.query("UPDATE inventory_stock SET quantity=2 WHERE variant_id=$1", [variantId]);
    const online = await buy(siteA, "protected-batch");
    await assert.rejects(pos(), { code: "ONLINE_STOCK_HELD" });
    await confirmOnlineOrder(businessId, online.saleId);
    assert.deepEqual(await stockRow(businessId, variantId), { quantity: 1, reserved_quantity: 0 });
  });

  it("decrements the component shelf and FIFO layers together for online assemblies", async () => {
    const { businessId, variantId, siteA, buy } = await sharedShelf("Assembled order", 4);
    const parent = await seedVariant(businessId, 0);
    const { setBom } = await import("../modules/bom/bom.service.js");
    await setBom(businessId, parent, { components: [{ componentVariantId: variantId, quantity: 2 }] });
    const online = await buy(siteA, "assembled-order", 1, parent);
    await confirmOnlineOrder(businessId, online.saleId);
    assert.equal((await confirmOnlineOrder(businessId, online.saleId)).duplicated, true);
    assert.deepEqual(await stockRow(businessId, variantId), { quantity: 2, reserved_quantity: 0 });
    assert.equal(
      (
        await pg!.query("SELECT quantity_remaining FROM inventory_batches WHERE variant_id=$1", [
          variantId,
        ])
      ).rows[0].quantity_remaining,
      2,
    );
    assert.equal((await stockRow(businessId, parent)).quantity, 0);
  });

  it("rejects a physical shortage before deducting any batch, then confirms after recount", async () => {
    const { businessId, variantId, siteA, buy } = await sharedShelf("Inventory recount", 2);
    const invoice = await buy(siteA, "held-units", 2);
    await pg!.query("UPDATE inventory_stock SET quantity=1 WHERE variant_id=$1", [variantId]);
    await assert.rejects(confirmOnlineOrder(businessId, invoice.saleId), /insufficient stock/i);
    assert.equal(
      (
        await pg!.query("SELECT quantity_remaining FROM inventory_batches WHERE variant_id=$1", [
          variantId,
        ])
      ).rows[0].quantity_remaining,
      2,
    );
    assert.deepEqual(await stockRow(businessId, variantId), { quantity: 1, reserved_quantity: 2 });
    await pg!.query("UPDATE inventory_stock SET quantity=2 WHERE variant_id=$1", [variantId]);
    await confirmOnlineOrder(businessId, invoice.saleId);
    assert.deepEqual(await stockRow(businessId, variantId), { quantity: 0, reserved_quantity: 0 });
  });

  it("serializes a physical sale and two websites competing for the last two units", async () => {
    const { businessId, variantId, siteA, siteB, buy, pos } = await sharedShelf("Shared shelf", 2);
    const result = await Promise.allSettled([
      pos(),
      buy(siteA, "race-website-a"),
      buy(siteB, "race-website-b"),
    ]);
    assert.equal(result.filter((r) => r.status === "fulfilled").length, 2);
    const loser = result.find((r) => r.status === "rejected");
    assert.match(loser?.reason?.message ?? "", /online stock|stock is reserved|insufficient stock/i);
    const row = await stockRow(businessId, variantId);
    assert.equal(row.quantity, row.reserved_quantity);
    const pending = await pg!.query("SELECT id FROM sales WHERE business_id=$1 AND status='pending'", [
      businessId,
    ]);
    for (const sale of pending.rows) await confirmOnlineOrder(businessId, sale.id);
    assert.deepEqual(await stockRow(businessId, variantId), { quantity: 0, reserved_quantity: 0 });
  });

  it("drains simultaneous counter and two-site checkouts without losing sales", async () => {
    const passes = process.env.CHANNEL_CONTENTION === "1" ? 10 : 1;
    for (let pass = 0; pass < passes; pass++) {
      const { businessId, variantId, siteA, siteB, buy, pos } = await sharedShelf("Counter traffic", 20);
      const results = await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) =>
          i % 3 === 0 ? pos() : buy(i % 3 === 1 ? siteA : siteB, "shared-load-" + i),
        ),
      );
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 20);
      for (const row of results)
        if (row.status === "rejected")
          assert.match(row.reason?.message ?? "", /online stock|stock is reserved|insufficient stock/i);
      const sales = await pg!.query("SELECT id,status FROM sales WHERE business_id=$1", [businessId]);
      assert.equal(sales.rowCount, 20);
      const pending = sales.rows.filter((s) => s.status === "pending");
      assert.ok(pending.length > 0);
      await Promise.all(pending.map((s) => confirmOnlineOrder(businessId, s.id)));
      assert.deepEqual(await stockRow(businessId, variantId), { quantity: 0, reserved_quantity: 0 });
    }
  });

  it("concurrent online orders cannot oversell the same stock", async () => {
    const owner = await createOwnerCtx(baseUrl, "Commerce Race Co");
    const variantId = await seedVariant(owner.businessId, 5);

    const attempt = (key: string) =>
      createOnlineOrder({
        businessId: owner.businessId,
        channel: "custom_storefront",
        integrationId: null,
        externalOrderId: `EXT-${key}`,
        locationId: null,
        customer: { name: "Racer" },
        lines: [{ variantId, quantity: 4 }],
        idempotencyKey: key,
      });

    const results = await Promise.allSettled([
      attempt(`race-${Date.now()}-x`),
      attempt(`race-${Date.now()}-y`),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one order may win");
    assert.equal(rejected.length, 1);

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock.reserved_quantity, 4);
    assert.equal(stock.quantity, 5);
  });

  it("reserved channel allocation caps online availability", async () => {
    const owner = await createOwnerCtx(baseUrl, "Commerce Alloc Co");
    const variantId = await seedVariant(owner.businessId, 10);
    const location = await pg!.query(
      "SELECT id FROM locations WHERE business_id = $1 AND is_default = true",
      [owner.businessId],
    );
    const integrationId = await seedIntegration(
      owner.businessId,
      location.rows[0]!.id as number,
    );
    await pg!.query(
      `INSERT INTO channel_inventory_allocations (business_id, integration_id, variant_id, location_id, mode, allocated_qty)
       VALUES ($1, $2, $3, $4, 'reserved', 2)`,
      [owner.businessId, integrationId, variantId, location.rows[0]!.id],
    );

    // Order for 3 exceeds the 2-unit online allocation.
    await assert.rejects(
      () =>
        createOnlineOrder({
          businessId: owner.businessId,
          channel: "custom_storefront",
          integrationId,
          externalOrderId: "EXT-ALLOC-1",
          locationId: null,
          customer: { name: "Buyer" },
          lines: [{ variantId, quantity: 3 }],
          idempotencyKey: `alloc-${Date.now()}-1`,
        }),
      /online stock/i,
    );

    // Order for 2 (the full allocation) succeeds.
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId,
      externalOrderId: "EXT-ALLOC-2",
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 2 }],
      idempotencyKey: `alloc-${Date.now()}-2`,
    });
    assert.equal(order.status, "pending");
    const available=async(site:number)=>(await import("../modules/commerce/reservations.service.js")).getOnlineAvailability(owner.businessId,location.rows[0].id,site,[variantId]);
    assert.equal((await available(integrationId)).get(variantId),0);
    const second=await seedIntegration(owner.businessId,location.rows[0].id);
    await pg!.query("INSERT INTO channel_policies(integration_id,business_id,location_id,buffer) VALUES ($1,$2,$3,3)",[second,owner.businessId,location.rows[0].id]);
    assert.equal((await available(second)).get(variantId),5);
    await pg!.query("UPDATE channel_policies SET product_ids='{}' WHERE integration_id=$1",[second]);
    assert.equal((await available(second)).get(variantId),0);
  });

  it("the sweep expires stale reservations — cancels abandoned prepaid, keeps COD for staff (C3-002)", async () => {
    const owner = await createOwnerCtx(baseUrl, "Commerce Expiry Co");
    // batch-tracked: confirm consumes FIFO from batches.
    const variantId = await seedVariant(owner.businessId, 10, "batch");
    const order = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: "EXT-EXP",
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 2 }],
      idempotencyKey: `exp-${Date.now()}`,
    });

    // Force the reservation stale.
    await pg!.query(
      "UPDATE inventory_reservations SET expires_at = now() - interval '1 minute' WHERE sale_id = $1",
      [order.saleId],
    );
    const results = await runCommerceSweeps();
    assert.ok(results.reservationsExpired >= 1);

    const stock = await stockRow(owner.businessId, variantId);
    assert.equal(stock.reserved_quantity, 0);
    // C3-002: a COD order (no gateway intent) survives the TTL — its hold
    // is released and the order is flagged for staff, never silently
    // cancelled 30 minutes after a real checkout.
    const codSale = await pg!.query("SELECT status FROM sales WHERE id = $1", [
      order.saleId,
    ]);
    assert.equal(codSale.rows[0]!.status, "pending");
    const events = await pg!.query(
      "SELECT event_type FROM sale_order_events WHERE sale_id = $1 ORDER BY id DESC LIMIT 1",
      [order.saleId],
    );
    assert.equal(events.rows[0]!.event_type, "reservation_expired");
    // The hold is gone — confirming later consumes whatever stock remains.
    await confirmOnlineOrder(owner.businessId, order.saleId);
    const confirmed = await pg!.query("SELECT status FROM sales WHERE id = $1", [
      order.saleId,
    ]);
    assert.equal(confirmed.rows[0]!.status, "completed");

    // An ABANDONED PREPAID checkout (gateway intent, never verified) still
    // auto-cancels — the customer walked away from the gateway.
    const prepaid = await createOnlineOrder({
      businessId: owner.businessId,
      channel: "custom_storefront",
      integrationId: null,
      externalOrderId: "EXT-EXP-2",
      locationId: null,
      customer: { name: "Buyer" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: `exp2-${Date.now()}`,
    });
    // The intent row marks this as an abandoned PREPAID checkout (the
    // gateway step was started and never verified). Inserted directly —
    // createSalePaymentIntent demands a live provider config the fixture
    // business has no reason to have.
    await pg!.query(
      `INSERT INTO sale_payment_intents (business_id, sale_id, provider, method, amount, idempotency_key, status)
       VALUES ($1, $2, 'sslcommerz', 'card', 10, $3, 'pending')`,
      [owner.businessId, prepaid.saleId, `exp2-intent-${Date.now()}`],
    );
    await pg!.query(
      "UPDATE inventory_reservations SET expires_at = now() - interval '1 minute' WHERE sale_id = $1",
      [prepaid.saleId],
    );
    await runCommerceSweeps();
    const prepaidSale = await pg!.query(
      "SELECT status FROM sales WHERE id = $1",
      [prepaid.saleId],
    );
    assert.equal(prepaidSale.rows[0]!.status, "cancelled");

    // Confirming an expired (cancelled) order fails loudly.
    await assert.rejects(
      () => confirmOnlineOrder(owner.businessId, prepaid.saleId),
      /cannot be confirmed/i,
    );
  });

  it("mode changes: online_only auto-creates a location; downgrade blocked with integrations", async () => {
    const owner = await createOwnerCtx(baseUrl, "Mode Change Co", { noLocation: true });
    const admin = await createOwnerCtx(baseUrl, "Mode Admin");

    // online_only without any location → "Online Store" auto-created.
    // WB-13: the mode switch lives on the dedicated PATCH /mode route — the
    // profile PUT no longer carries a parallel mode write path.
    const put = await fetch(`${baseUrl}/api/businesses/${owner.businessId}/mode`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ mode: "online_only" }),
    });
    assert.equal(put.status, 200);
    const detail = (await (
      await fetch(`${baseUrl}/api/businesses/${owner.businessId}`, {
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "X-Business-Id": String(owner.businessId),
        },
      })
    ).json()) as { business: { mode: string } };
    assert.equal(detail.business.mode, "online_only");
    const locations = await pg!.query(
      "SELECT name FROM locations WHERE business_id = $1",
      [owner.businessId],
    );
    assert.equal(locations.rows[0]!.name, "Online Store");

    // Downgrade blocked while an integration is connected.
    await seedIntegration(owner.businessId, null);
    const blocked = await fetch(`${baseUrl}/api/businesses/${owner.businessId}/mode`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
        "X-Business-Id": String(owner.businessId),
      },
      body: JSON.stringify({ mode: "physical_only" }),
    });
    assert.equal(blocked.status, 409);

    // Non-admin guard sanity (admin routes untouched).
    const forbidden = await fetch(`${baseUrl}/api/saas/overview`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    assert.equal(forbidden.status, 403);
    void admin;
  });
});

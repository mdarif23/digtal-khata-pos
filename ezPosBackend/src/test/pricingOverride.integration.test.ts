/**
 * POS price override + minimum-price protection integration tests — Phase 6
 * (report §18 gate: permission matrix tests). Covers: the
 * pricing.price_override permission gate, the override snapshot (sale line
 * charged at the cashier's price, variant row untouched, price_adjustments
 * entry with signed amount + reason, audit row), the quote warnings for
 * below-minimum lines, the createSale block without
 * pricing.below_minimum_override, the mandatory reason when approved, the
 * business-wide margin floor, selected lot cost, coupon/VAT, and the
 * receipt rendering the attribution breakdown.
 *
 * Double-guarded: INTEGRATION_TESTS=1 AND DATABASE_URL at ezpos_test.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { buildApp } from "../app.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("pos price override + minimum floors integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";
  let pgClient: import("pg").Client | undefined;

  before(async () => {
    const { default: pg } = await import("pg");
    pgClient = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await pgClient.connect();
    const db = await pgClient.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    await pgClient.query(
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active)
       VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true)
       ON CONFLICT (slug) DO UPDATE
       SET limits = NULL,
           features = '{"multiLocation":true,"advancedReports":true,"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"multipleOnlineStores":true,"advancedWebhooks":true}'::jsonb,
           is_active = true`,
    );
    const { ensureRbacSeed } = await import("../rbac/seed.js");
    await ensureRbacSeed();

    const app = buildApp();
    server = app.listen(0);
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server?.close();
    await pgClient?.end();
  });

  const uniqueEmail = () =>
    `pricing-override-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.test`;

  let token = "";
  let businessId = 0;
  let locationId = 0;
  let variantPriced = 0; // price 100, cost 50, 30 on hand
  let variantZeroCost = 0; // price 100, explicitly zero-cost stock
  let overriderToken = ""; // pricing.price_override + below_minimum_override
  let plainToken = ""; // no pricing permissions
  let priceOnlyToken = ""; // price_override but NOT below_minimum_override

  async function api(
    method: string,
    path: string,
    body?: unknown,
    overrides: Record<string, string> = {},
  ) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
        ...overrides,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  function quoteWith(bearer: string, items: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
    return fetch(`${baseUrl}/api/sales/quote`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        "X-Business-Id": String(businessId),
      },
      body: JSON.stringify({ items, cartDiscount: null, vatPercent: null, ...extra }),
    }).then(async (res) => ({ status: res.status, json: await res.json() }));
  }

  function saleWith(bearer: string, items: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
    return fetch(`${baseUrl}/api/sales`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        "X-Business-Id": String(businessId),
      },
      body: JSON.stringify({
        saleDate: new Date().toISOString(),
        customerId: null,
        payments: [{ method: "cash", amount: 1, tendered: 1 }],
        discount: null,
        vatPercent: 0,
        items,
        ...extra,
      }),
    }).then(async (res) => ({ status: res.status, json: await res.json() }));
  }

  async function makeUser(permissionKeys: string[]): Promise<string> {
    const roleRes = await api("POST", "/api/roles", {
      name: `Override Role ${Date.now()}-${Math.round(Math.random() * 1e6)}`,
      permissionKeys,
    });
    const roleId = (roleRes.json as { data: { id: number } }).data.id;
    const userRes = await api("POST", "/api/users", {
      fullName: "Override User",
      email: uniqueEmail(),
      password: "strong-password-123",
      roleIds: [roleId],
      locationIds: [locationId],
    });
    const email = (userRes.json as { data: { email: string } }).data.email;
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    return ((await login.json()) as { accessToken: string }).accessToken;
  }

  before(async () => {
    const email = uniqueEmail();
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Override Owner", email, password: "strong-password-123" }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    token = ((await login.json()) as { accessToken: string }).accessToken;
    const biz = await fetch(`${baseUrl}/api/businesses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: `Override Biz ${Date.now()}` }),
    });
    assert.equal(biz.status, 201);
    businessId = ((await biz.json()) as { business: { id: number } }).business.id;
    const loc = await fetch(`${baseUrl}/api/locations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Business-Id": String(businessId),
      },
      body: JSON.stringify({ name: "Main Store" }),
    });
    assert.equal(loc.status, 201);
    locationId = ((await loc.json()) as { data: { id: number } }).data.id;

    const variants: number[] = [];
    for (const spec of [
      { name: "Override Priced", price: 100, qty: 30, cost: 50 },
      { name: "Override Zero Cost", price: 100, qty: 10, cost: 0 },
    ]) {
      const unit = await api("POST", "/api/product/unit", {
        unitName: `${spec.name} Unit ${Date.now()}`,
        abbreviation: "ou",
      });
      const unitId = (unit.json as { data: { value: number } }).data.value;
      const prod = await api("POST", "/api/product", {
        name: spec.name,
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
        source: "purchase",
        variants: [
          {
            sku: "",
            barcode: null,
            sellingPrice: spec.price,
            alertQuantity: 0,
            isDefault: true,
            status: "active",
            imageUrl: null,
            imageFile: null,
            batchNumber: "",
            purchasePrice: 0,
            quantity: 0,
            expiryDate: null,
          },
        ],
      });
      assert.equal(prod.status, 201, JSON.stringify(prod.json));
      const list = await api("GET", "/api/products");
      const found = (list.json as { id: number; name: string }[]).find(
        (p) => p.name === spec.name,
      )!;
      const detail = await api("GET", `/api/product/${found.id}`);
      const id = (detail.json as { variants: { id: number }[] }).variants[0]!.id;
      variants.push(id);
      await pgClient!.query(
        `INSERT INTO inventory_batches
          (business_id, variant_id, location_id, batch_number, purchase_price, quantity_received, quantity_remaining)
          VALUES ($1, $2, $3, $4, $5, $6, $6)`,
        [businessId, id, locationId, `Override-fixture-${id}`, spec.cost, spec.qty],
      );
      await pgClient!.query(
        `INSERT INTO inventory_stock (business_id, variant_id, location_id, quantity) VALUES ($1, $2, $3, $4)
         ON CONFLICT (business_id, variant_id, location_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
        [businessId, id, locationId, spec.qty],
      );
    }
    variantPriced = variants[0]!;
    variantZeroCost = variants[1]!;

    // Base sale permissions are required to reach the override/floor gates at
    // all — without pos.create_sale every sale 403s before pricing runs. The
    // line-discount cases also need pos.apply_discount.
    overriderToken = await makeUser([
      "pos.view",
      "pos.create_sale",
      "pos.apply_discount",
      "pricing.price_override",
      "pricing.below_minimum_override",
    ]);
    plainToken = await makeUser([
      "pos.view",
      "pos.create_sale",
      "pos.apply_discount",
    ]);
    // Sits at the override gate: may price-override, but a below-floor line
    // still 400s because allowBelowMinimum stays false.
    priceOnlyToken = await makeUser([
      "pos.view",
      "pos.create_sale",
      "pos.apply_discount",
      "pricing.price_override",
    ]);
  });

  it("quotes an override and warns when the line lands below its minimum", async () => {
    // Normal override: quoted total reflects the cashier's price.
    const ok = await quoteWith(token, [
      { variantId: variantPriced, quantity: 2, discount: null, priceOverride: { unitPrice: 80 } },
    ]);
    assert.equal(
      (ok.json as { data: { finalTotal: number; warnings?: unknown } }).data.finalTotal,
      160,
    );
    assert.equal(
      (ok.json as { data: { warnings?: unknown } }).data.warnings,
      undefined,
    );

    // Below the floor: warning present, total still quoted.
    await pgClient!.query(
      `UPDATE product_variants SET min_selling_price = 90 WHERE id = $1`,
      [variantPriced],
    );
    const warned = await quoteWith(token, [
      { variantId: variantPriced, quantity: 1, discount: null, priceOverride: { unitPrice: 80 } },
    ]);
    const data = (warned.json as {
      data: {
        finalTotal: number;
        warnings: {
          variantId: number;
          code: string;
          effectiveUnitPrice: number;
          minPrice: number | null;
          message: string;
        }[];
      };
    }).data;
    assert.equal(data.warnings.length, 1);
    assert.equal(data.warnings[0]!.code, "below_minimum");
    assert.equal(data.warnings[0]!.effectiveUnitPrice, 80);
    assert.equal(data.warnings[0]!.minPrice, 90);
    assert.equal(data.finalTotal, 80);
    await pgClient!.query(
      `UPDATE product_variants SET min_selling_price = NULL WHERE id = $1`,
      [variantPriced],
    );
  });

  it("routes a below-cost clearance through manager approval even for a privileged cashier", async () => {
    const priceOverride = { unitPrice: 1, reason: "Inventory clearance", clearance: true };
    const line = { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: null, priceOverride };
    const quoted = await quoteWith(overriderToken, [line]);
    assert.equal(quoted.status, 200, JSON.stringify(quoted.json));
    assert.equal(quoted.json.data.marginProtection.approvalRequired, true);
    const regular = await quoteWith(overriderToken, [{ ...line, priceOverride: { ...priceOverride, clearance: false } }]);
    assert.notEqual(quoted.json.data.marginProtection.reviewKey, regular.json.data.marginProtection.reviewKey);
    const denied = await saleWith(overriderToken, [line], {
      payments: [{ method: "cash", amount: 1, tendered: 1 }],
      belowMinimumReason: "Inventory clearance",
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    assert.equal((await api("POST", "/api/manager-approval/pin", { pin: "483926" })).status, 200);
    const minted = await api("POST", "/api/manager-approval/verify", {
      pin: "483926", opType: "pricing.below_minimum",
      payload: { reviewKey: quoted.json.data.marginProtection.reviewKey, reason: priceOverride.reason },
    });
    assert.equal(minted.status, 200, JSON.stringify(minted.json));
    const approvedSale = {
      payments: [{ method: "cash", amount: 1, tendered: 1 }],
      reviewedTotal: 1, belowMinimumReason: priceOverride.reason, pricingApprovalToken: minted.json.data.approvalToken,
    };
    const accepted = await saleWith(overriderToken, [line], approvedSale);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
    assert.equal((await saleWith(overriderToken, [line], approvedSale)).status, 409);
  });

  it("blocks overrides without pricing.price_override and permits with it", async () => {
    const denied = await saleWith(plainToken, [
      { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: null, priceOverride: { unitPrice: 80 } },
    ]);
    assert.equal(denied.status, 403);

    const allowed = await saleWith(overriderToken, [
      { variantId: variantPriced, quantity: 2, unitPrice: 100, discount: null, priceOverride: { unitPrice: 80 } },
    ], {
      payments: [{ method: "cash", amount: 160, tendered: 160 }],
    });
    assert.equal(allowed.status, 201, JSON.stringify(allowed.json));
    const saleId = (allowed.json as { data: { sale: { id: number; finalTotal: number } } }).data.sale.id;
    assert.equal(
      (allowed.json as { data: { sale: { finalTotal: number } } }).data.sale.finalTotal,
      160,
    );

    const rows = await pgClient!.query(
      `SELECT selling_price, price_adjustments FROM sale_items WHERE sale_id = $1`,
      [saleId],
    );
    const item = rows.rows[0] as { selling_price: string; price_adjustments: { kind: string; name: string | null; amount: number; reason: string | null }[] };
    // Charged at the cashier's price; the variant row stays untouched.
    assert.equal(Number(item.selling_price), 80);
    const overrideEntry = item.price_adjustments.find((a) => a.name === "Price override");
    assert.ok(overrideEntry);
    assert.equal(overrideEntry.amount, 40); // (100 − 80) × 2 saved
    const variantRow = await pgClient!.query(
      `SELECT selling_price FROM product_variants WHERE id = $1`,
      [variantPriced],
    );
    assert.equal(Number(variantRow.rows[0]!.selling_price), 100);

    const audit = await pgClient!.query(
      `SELECT action, metadata FROM audit_log WHERE entity_type = 'sale' AND entity_id = $1 AND action = 'pricing.price_override'`,
      [saleId],
    );
    assert.equal(audit.rows.length, 1);
    void audit;
  });

  it("blocks a sale below the minimum floor without the override permission", async () => {
    await pgClient!.query(
      `UPDATE product_variants SET min_selling_price = 90 WHERE id = $1`,
      [variantPriced],
    );
    // price_override WITHOUT below_minimum_override → the controller override
    // gate passes, but the floor still blocks (400) because allowBelowMinimum
    // stays false.
    const blocked = await saleWith(priceOnlyToken, [
      { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: null, priceOverride: { unitPrice: 80 } },
    ], { payments: [{ method: "cash", amount: 80, tendered: 80 }] });
    assert.equal(blocked.status, 400);
    assert.match(
      String((blocked.json as { message: string }).message),
      /below the minimum/,
    );

    // Even the overrider needs a reason.
    const noReason = await saleWith(overriderToken, [
      { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: null, priceOverride: { unitPrice: 80 } },
    ], {
      payments: [{ method: "cash", amount: 80, tendered: 80 }],
    });
    assert.equal(noReason.status, 400);
    assert.match(String((noReason.json as { message: string }).message), /reason/i);

    // With the reason the sale goes through and the approval is snapshotted.
    const approved = await saleWith(overriderToken, [
      { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: null, priceOverride: { unitPrice: 80 } },
    ], {
      payments: [{ method: "cash", amount: 80, tendered: 80 }],
      belowMinimumReason: "Damaged box, manager approved",
    });
    assert.equal(approved.status, 201, JSON.stringify(approved.json));
    const saleId = (approved.json as { data: { sale: { id: number } } }).data.sale.id;
    const items = await pgClient!.query(
      `SELECT price_adjustments FROM sale_items WHERE sale_id = $1`,
      [saleId],
    );
    const adjustments = (items.rows[0] as { price_adjustments: { name: string | null; amount: number; reason: string | null }[] }).price_adjustments;
    const approval = adjustments.find((a) => a.name === "Below-minimum approval");
    assert.ok(approval);
    assert.equal(approval.reason, "Damaged box, manager approved");
    await pgClient!.query(
      `UPDATE product_variants SET min_selling_price = NULL WHERE id = $1`,
      [variantPriced],
    );
  });

  it("enforces the business-wide margin floor and accepts genuinely zero-cost stock", async () => {
    const settings = await api("PUT", "/api/pricing/settings", { minMarginPercent: 40 });
    assert.equal(settings.status, 200, JSON.stringify(settings.json));

    // variantPriced: cost 50 → 40% margin needs a charge ≥ 83.33/unit.
    // A 20% LINE discount drives the charge to 80 → blocked without the
    // below-minimum permission (no override needed to trigger the floor).
    const discounted = await saleWith(plainToken, [
      { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: { type: "percentage", value: 20 } },
    ], {
      payments: [{ method: "cash", amount: 80, tendered: 80 }],
    });
    assert.equal(discounted.status, 400);
    assert.match(String((discounted.json as { message: string }).message), /margin/i);

    // Quote warns with the margin detail.
    const q = await quoteWith(token, [
      { variantId: variantPriced, quantity: 1, discount: { type: "percentage", value: 20 } },
    ]);
    const warnings = (q.json as { data: { warnings: { marginPercent: number; floorMarginPercent: number }[] } }).data.warnings;
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]!.floorMarginPercent, 40);
    assert.ok(warnings[0]!.marginPercent < 40);

    // Overrider + reason → approved.
    const approved = await saleWith(overriderToken, [
      { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: { type: "percentage", value: 20 } },
    ], {
      payments: [{ method: "cash", amount: 80, tendered: 80 }],
      belowMinimumReason: "Clearance, owner approved",
    });
    assert.equal(approved.status, 201, JSON.stringify(approved.json));

    const zeroCost = await saleWith(overriderToken, [
      { variantId: variantZeroCost, quantity: 1, unitPrice: 100, discount: null, priceOverride: { unitPrice: 10 } },
    ], {
      payments: [{ method: "cash", amount: 10, tendered: 10 }],
    });
    assert.equal(zeroCost.status, 201, JSON.stringify(zeroCost.json));

    const reset = await api("PUT", "/api/pricing/settings", { minMarginPercent: null });
    assert.equal(reset.status, 200);
  });

  it("renders the attribution breakdown on the receipt", async () => {
    const sale = await saleWith(overriderToken, [
      { variantId: variantPriced, quantity: 1, unitPrice: 100, discount: null, priceOverride: { unitPrice: 70, reason: "Loyalty gesture" } },
    ], {
      payments: [{ method: "cash", amount: 70, tendered: 70 }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.json));
    const saleId = (sale.json as { data: { sale: { id: number } } }).data.sale.id;
    const receipt = await api("GET", `/api/sales/${saleId}/receipt`);
    assert.equal(receipt.status, 200);
    const line = (receipt.json as {
      items: { priceAdjustments: { kind: string; name: string | null; amount: number; reason: string | null }[] }[];
    }).items[0]!;
    const overrideEntry = line.priceAdjustments.find((a) => a.name === "Price override");
    assert.ok(overrideEntry);
    assert.equal(overrideEntry.amount, 30);
    assert.equal(overrideEntry.reason, "Loyalty gesture");
  });

  it("protects the selected landed-cost lot after a coupon and inclusive VAT, with one-time approval", async () => {
    const db = pgClient!;
    const [batch] = (await db.query(
      `INSERT INTO inventory_batches
        (business_id, variant_id, location_id, batch_number, purchase_price, additional_cost_per_unit,
         quantity_received, quantity_remaining)
       VALUES ($1, $2, $3, 'Margin-high-cost', 75, 5, 2, 2) RETURNING id`,
      [businessId, variantPriced, locationId],
    )).rows;
    const [tax] = (await db.query(
      `INSERT INTO tax_rates (business_id, name, rate, is_inclusive) VALUES ($1, 'Inclusive VAT', 20, true) RETURNING id`,
      [businessId],
    )).rows;
    await db.query(
      `INSERT INTO product_taxes (product_id, tax_rate_id) SELECT product_id, $2 FROM product_variants WHERE id = $1`,
      [variantPriced, tax.id],
    );
    await db.query(
      `INSERT INTO coupons (business_id, code, discount_type, value) VALUES ($1, 'MARGIN10', 'fixed', 10)`,
      [businessId],
    );
    assert.equal((await api("PATCH", "/api/pos-settings", { approvalRequired: { below_minimum_price: true } })).status, 200);
    assert.equal((await api("POST", "/api/manager-approval/pin", { pin: "483926" })).status, 200);

    const lines = [{ variantId: variantPriced, quantity: 1, unitPrice: 100, batchId: batch.id, discount: null }];
    const regular = await quoteWith(token, [{ variantId: variantPriced, quantity: 1 }], { couponCode: "MARGIN10" });
    assert.equal(regular.json.data.warnings, undefined);
    const withoutCoupon = await quoteWith(token, lines);
    assert.equal(withoutCoupon.json.data.marginProtection.maxAdditionalCartDiscount, 4);
    const quoted = await quoteWith(plainToken, lines, { couponCode: "MARGIN10" });
    assert.equal(quoted.status, 200);
    assert.equal(quoted.json.data.finalTotal, 90);
    assert.equal(quoted.json.data.warnings[0].effectiveUnitPrice, 73.33);
    assert.equal(quoted.json.data.warnings[0].marginPercent, null);
    assert.equal(quoted.json.data.marginProtection.maxAdditionalCartDiscount, null);
    const reviewKey = quoted.json.data.marginProtection.reviewKey;
    const reason = "Approved clearance";
    const details = { couponCode: "MARGIN10", reviewedTotal: 90, belowMinimumReason: reason,
      payments: [{ method: "cash", amount: 90, tendered: 90 }] };
    const blocked = await saleWith(plainToken, lines, details);
    assert.equal(blocked.status, 400);
    assert.match(blocked.json.message, /below the minimum/);
    assert.equal((await db.query("SELECT quantity_remaining FROM inventory_batches WHERE id = $1", [batch.id])).rows[0].quantity_remaining, 2);
    const minted = await api("POST", "/api/manager-approval/verify", {
      pin: "483926", opType: "pricing.below_minimum", payload: { reviewKey, reason },
    });
    assert.equal(minted.status, 200);
    const withApproval = { ...details, pricingApprovalToken: minted.json.data.approvalToken };
    await db.query("UPDATE inventory_batches SET additional_cost_per_unit = 6 WHERE id = $1", [batch.id]);
    const stale = await saleWith(plainToken, lines, withApproval);
    assert.equal(stale.status, 403, JSON.stringify(stale.json));
    await db.query("UPDATE inventory_batches SET additional_cost_per_unit = 5 WHERE id = $1", [batch.id]);
    const accepted = await saleWith(plainToken, lines, withApproval);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
    const item = await db.query("SELECT id, cost_at_sale, price_adjustments FROM sale_items WHERE sale_id = $1", [accepted.json.data.sale.id]);
    assert.equal(Number(item.rows[0].cost_at_sale), 80);
    assert.ok(item.rows[0].price_adjustments.some((entry: { reason: string }) => entry.reason === reason));
    assert.equal((await saleWith(plainToken, lines, withApproval)).status, 409);
    await db.query("UPDATE product_variants SET selling_price = 200 WHERE id = $1", [variantPriced]);
    const refund = await api("POST", `/api/sold_products/refund/${item.rows[0].id}`, {
      reason: "customer_request", disposition: "restock",
    });
    assert.equal(refund.status, 200, JSON.stringify(refund.json));
    const refundRows = await db.query("SELECT refund_total FROM sale_refunds WHERE sale_id = $1", [accepted.json.data.sale.id]);
    assert.equal(Number(refundRows.rows[0].refund_total), 90);
    assert.equal((await db.query("SELECT quantity_remaining FROM inventory_batches WHERE id = $1", [batch.id])).rows[0].quantity_remaining, 2);
  });

  it("resolves assigned lists, prices mixed units by their combined quantity, and snapshots the winning rule", async () => {
    const db = pgClient!;
    const otherLocation = await api("POST", "/api/locations", { name: "Wholesale Branch" });
    assert.equal(otherLocation.status, 201, JSON.stringify(otherLocation.json));
    const branchId = otherLocation.json.data.id;
    const [group] = (await db.query(
      "INSERT INTO customer_groups (business_id, name) VALUES ($1, 'Trade') RETURNING id", [businessId],
    )).rows;
    const [member, direct] = (await db.query(
      "INSERT INTO customers (business_id, name, customer_group_id) VALUES ($1, 'Member', $2), ($1, 'Direct', $2) RETURNING id",
      [businessId, group.id],
    )).rows;
    const list = async (
      name: string, assignments: Record<string, unknown>[], value: number, extra: Record<string, unknown> = {},
    ) => {
      const result = await api("POST", "/api/pricing/price-lists", {
        name, kind: name === "Standard retail" ? "retail" : "wholesale",
        assignments, rules: [{ variantId: variantZeroCost, method: "fixed", value }], ...extra,
      });
      assert.equal(result.status, 201, JSON.stringify(result.json));
      return result.json.data;
    };
    const retail = await list("Standard retail", [{}], 120);
    await list("Counter", [{ channel: "pos" }], 110);
    await list("Branch", [{ locationId: branchId, channel: "pos" }], 105);
    await list("Trade group", [{ groupId: group.id }], 100, { priority: 100 });
    const directList = await list("Direct trade", [{ customerId: direct.id, channel: "pos" }], 95, {
      rules: [
        { variantId: variantZeroCost, method: "fixed", value: 95, maxQuantity: 5 },
        { variantId: variantZeroCost, method: "fixed", value: 90, minQuantity: 6 },
      ],
    });
    const web = await list("Online retail", [{ channel: "custom_storefront" }], 118);
    const { getStorefrontProduct } = await import("../modules/storefront/storefront.catalog.service.js");
    const q = [{ variantId: variantZeroCost, quantity: 1 }];
    assert.equal((await quoteWith(token, q)).json.data.finalTotal, 110);
    assert.equal((await quoteWith(token, q, { customerId: member.id })).json.data.finalTotal, 100);
    assert.equal((await quoteWith(token, q, { customerId: direct.id })).json.data.finalTotal, 95);
    const branchQuote = await api("POST", "/api/sales/quote", { items: q }, { "X-Location-Id": String(branchId) });
    assert.equal(branchQuote.json.data.finalTotal, 105);
    assert.equal((await api("PUT", `/api/pricing/price-lists/${retail.id}`, { ...retail, revision: retail.revision + 1 })).status, 409);

    const pack = await api("POST", "/api/product/unit", { unitName: "Trade pack", abbreviation: "tp" });
    const [product] = (await db.query("SELECT product_id FROM product_variants WHERE id = $1", [variantZeroCost])).rows;
    const listing = await getStorefrontProduct({
      keyId: 0, businessId, integrationId: null, scopes: [], isPublishable: true, mode: "omnichannel",
    }, product.product_id);
    assert.equal(listing?.variants[0]?.price, 118);
    const conversion = await api("POST", `/api/product/${product.product_id}/uom`, {
      unitId: pack.json.data.value, conversionFactor: 5, isPurchaseEnabled: false, isSaleEnabled: true, salePrice: 490,
    });
    assert.equal(conversion.status, 201, JSON.stringify(conversion.json));
    const mixed = [
      { ...q[0]!, discount: null, unitPrice: 1, uomConversionId: conversion.json.data.id },
      { ...q[0]!, discount: null, unitPrice: 1 },
    ];
    const quoted = await quoteWith(token, mixed, { customerId: direct.id });
    assert.equal(quoted.json.data.finalTotal, 540);
    assert.equal(quoted.json.data.prices[0].enteredUnitPrice, 450);
    assert.equal(quoted.json.data.prices[0].source.quantity, 6);
    const sale = await saleWith(token, mixed, {
      customerId: direct.id, reviewedTotal: 540, payments: [{ method: "cash", amount: 540, tendered: 540 }],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.json));
    const sold = await db.query(
      "SELECT quantity, selling_price, price_adjustments FROM sale_items WHERE sale_id = $1 ORDER BY quantity DESC",
      [sale.json.data.sale.id],
    );
    assert.deepEqual(sold.rows.map((row) => Number(row.quantity)), [5, 1]);
    assert.ok(sold.rows.every((row) => Number(row.selling_price) === 90 &&
      row.price_adjustments.some((adj: { listId: number }) => adj.listId === directList.id)));

    const { createOnlineOrder, OnlineOrderTotalChanged } = await import("../modules/commerce/orders.service.js");
    const request = {
      businessId, locationId, channel: "custom_storefront" as const, integrationId: null,
      idempotencyKey: `price-list-web-${businessId}`, lines: [{ variantId: variantZeroCost, quantity: 2 }],
      customer: { name: "Storefront buyer" }, deliveryPricing: { rate: 15, freeThreshold: 240 },
    };
    await assert.rejects(createOnlineOrder({ ...request, reviewedTotal: 240 }), (error: unknown) =>
      error instanceof OnlineOrderTotalChanged && error.quote.total === 251 && error.quote.deliveryFee === 15);
    const order = await createOnlineOrder({ ...request, reviewedTotal: 251 });
    assert.equal(order.total, 251);
    const stored = await db.query("SELECT price_adjustments FROM sale_items WHERE sale_id = $1", [order.saleId]);
    assert.equal(stored.rows[0].price_adjustments[0].listId, web.id);
    const { readWooCommerceAmounts } = await import("../modules/integrations/integrations.service.js");
    const upstream = {
      id: 1, status: "processing", currency: "BDT", total: "97.00", total_tax: "8.00", shipping_total: "9.00",
      line_items: [{ quantity: 1, subtotal: "100.00", total: "80.00", total_tax: "8.00" }],
    };
    assert.throws(() => readWooCommerceAmounts({ ...upstream, total: "98.00" }), /reconciliation/);
    const imported = await createOnlineOrder({
      businessId, locationId, integrationId: null, channel: "woocommerce",
      idempotencyKey: `price-list-wc-${businessId}`, customer: { name: "Marketplace buyer" },
      lines: [{ variantId: variantZeroCost, quantity: 1 }], externalPricing: readWooCommerceAmounts(upstream),
    });
    assert.equal(imported.total, 97);
    const importedLines = await db.query("SELECT selling_price, discount, line_total, tax_amount FROM sale_items WHERE sale_id = $1", [imported.saleId]);
    const { selling_price, discount, line_total, tax_amount } = importedLines.rows[0];
    assert.deepEqual([selling_price, discount, line_total, tax_amount].map(Number), [100, 20, 80, 8]);
    const deactivate = await api("PUT", `/api/pricing/price-lists/${directList.id}`, { ...directList, isActive: false });
    assert.equal(deactivate.status, 200, JSON.stringify(deactivate.json));
    assert.equal((await quoteWith(token, q, { customerId: direct.id })).json.data.finalTotal, 100);
    const protectedSnapshot = await db.query("SELECT DISTINCT selling_price FROM sale_items WHERE sale_id = $1", [sale.json.data.sale.id]);
    assert.deepEqual(protectedSnapshot.rows.map((row) => Number(row.selling_price)), [90]);
  });

  it("blocks cross-tenant assignments and restricts management to pricing managers", async () => {
    const foreign = await api("POST", "/api/businesses", { name: `Foreign list tenant ${Date.now()}` });
    assert.equal(foreign.status, 201, JSON.stringify(foreign.json));
    const foreignBusinessId = foreign.json.business.id;
    const [foreignCustomer] = (await pgClient!.query(
      "INSERT INTO customers (business_id, name) VALUES ($1, 'Foreign customer') RETURNING id",
      [foreignBusinessId],
    )).rows;
    const payload = {
      name: "Foreign assignment", kind: "wholesale",
      assignments: [{ customerId: foreignCustomer.id }],
      rules: [{ variantId: variantZeroCost, method: "fixed", value: 50 }],
    };
    const unauthorized = await api("POST", "/api/pricing/price-lists", payload, { Authorization: `Bearer ${plainToken}` });
    assert.equal(unauthorized.status, 403);
    const invalid = await api("POST", "/api/pricing/price-lists", payload);
    assert.equal(invalid.status, 400);
    const lists = await api("GET", "/api/pricing/price-lists");
    assert.ok(!lists.json.data.some((entry: { name: string }) => entry.name === payload.name));
  });

  it("reports net merchandise and sold cost after restocked returns for the selected location", async () => {
    const location = await api("POST", "/api/locations", { name: "Profitability fixture" });
    assert.equal(location.status, 201, JSON.stringify(location.json));
    const outlet = location.json.data.id;
    const headers = { "X-Location-Id": String(outlet) };
    const db = pgClient!;
    const [sale] = (await db.query(
      // Raw fixture inserts bypass checkout's per-business invoice sequence.
      `INSERT INTO sales (business_id, location_id, status, channel, subtotal, discount, vat, final_total, delivery_fee, invoice_number)
       VALUES ($1, $2, 'completed', 'pos', 210, 20, 18, 205, 5, 'TEST-PROFIT-' || $2::integer) RETURNING id`,
      [businessId, outlet],
    )).rows;
    const [line] = (await db.query(
      `INSERT INTO sale_items (business_id, sale_id, variant_id, quantity, selling_price, cost_at_sale, line_total, discount, price_adjustments)
       VALUES ($1, $2, $3, 2, 60, 30, 110, 10, '[{"kind":"group","amount":5}]'),
              ($1, $2, $4, 1, 90, 40, 90, 0, '[]') RETURNING id`,
      [businessId, sale.id, variantZeroCost, variantPriced],
    )).rows;
    await db.query("INSERT INTO sale_charges (business_id, sale_id, label, amount) VALUES ($1, $2, 'Service', 2)", [businessId, sale.id]);
    const [refund] = (await db.query(
      "INSERT INTO sale_refunds (business_id, location_id, sale_id, status, refund_total) VALUES ($1, $2, $3, 'restock', 20.50) RETURNING id",
      [businessId, outlet, sale.id],
    )).rows;
    await db.query(
      "INSERT INTO sale_refund_items (business_id, refund_id, sale_item_id, quantity, refund_total) VALUES ($1, $2, $3, 1, 20.50)",
      [businessId, refund.id, line.id],
    );
    const path = "/api/pricing/intelligence/profitability?period=today&highVolume=1&targetMargin=50&channel=pos";
    const report = await api("GET", path, undefined, headers);
    assert.equal(report.status, 200, JSON.stringify(report.json));
    const { totals, rows, matrix, channels, series, totalRows } = report.json.data;
    // Merchandise is 205 - 18 VAT - 5 delivery - 2 service. The posted-return
    // policy reverses 1.80 VAT from the 20.50 refund, leaving 18.70 net.
    assert.deepEqual([totals.quantity, totals.revenue, totals.cogs, totals.grossProfit, totals.margin, totals.discounts, totals.contribution],
      [2, 161.3, 70, 91.3, 56.6, 20, 96.3]);
    assert.equal(totalRows, 2);
    assert.ok(matrix.some((bucket: { classification: string }) => bucket.classification === "star"));
    assert.equal(Math.round(rows.reduce((sum: number, row: { revenue: number }) => sum + row.revenue, 0) * 100), 16130);
    assert.equal(channels[0].cogs, 70);
    assert.equal(channels[0].contribution, 96.3);
    assert.equal(series[0].grossProfit, 91.3);
    const page = await api("GET", path + "&page=2&limit=1", undefined, headers);
    assert.equal(page.json.data.rows.length, 1);
    assert.equal(page.json.data.rows[0].variantId, rows[1].variantId);
    const otherChannel = await api("GET", path.replace("channel=pos", "channel=woocommerce"), undefined, headers);
    assert.equal(otherChannel.json.data.totals.revenue, 0);
    assert.equal((await api("GET", path, undefined, { ...headers, Authorization: `Bearer ${plainToken}` })).status, 403);
  });

  it("alerts on actual supplier receipt costs and recommends a reviewable replacement price", async () => {
    const location = await api("POST", "/api/locations", { name: "Supplier costs fixture" });
    assert.equal(location.status, 201, JSON.stringify(location.json));
    const outlet = location.json.data.id;
    const db = pgClient!;
    const { db: orm } = await import("../db/schema/index.js");
    const { checkPriceIncreasesInTx, updateAlertSettings } = await import("../modules/procurement/priceAlerts.service.js");
    await updateAlertSettings(businessId, { enabled: true, increaseThresholdPercent: 10 });
    const [supplier] = (await db.query("INSERT INTO suppliers (business_id, name) VALUES ($1, 'Supplier evidence') RETURNING id",
      [businessId])).rows;
    async function receipt(price: number, additionalCost: number) {
      const [purchase] = (await db.query(
        "INSERT INTO purchases (business_id, location_id, supplier_id, status) VALUES ($1, $2, $3, 'received') RETURNING id",
        [businessId, outlet, supplier.id],
      )).rows;
      const [item] = (await db.query(
        "INSERT INTO purchase_items (business_id, purchase_id, variant_id, quantity, received_quantity, unit_cost) VALUES ($1, $2, $3, 10, 10, 80) RETURNING id",
        [businessId, purchase.id, variantZeroCost],
      )).rows;
      const [batch] = (await db.query(
        `INSERT INTO inventory_batches (business_id, variant_id, location_id, purchase_item_id, batch_number, purchase_price, additional_cost_per_unit, quantity_received, quantity_remaining)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 10, 10) RETURNING id`,
        [businessId, variantZeroCost, outlet, item.id, `receipt-${purchase.id}`, price, additionalCost],
      )).rows;
      return { businessId, locationId: outlet, supplierId: supplier.id, purchaseId: purchase.id, batchIds: [batch.id] };
    }
    const initial = await receipt(100, 0);
    await orm.transaction((tx) => checkPriceIncreasesInTx(tx, initial));
    const raised = await receipt(120, 5);
    await orm.transaction((tx) => checkPriceIncreasesInTx(tx, raised));
    await orm.transaction((tx) => checkPriceIncreasesInTx(tx, raised));
    const path = "/api/pricing/intelligence/recommendations?targetMargin=30";
    const report = await api("GET", path, undefined, { "X-Location-Id": String(outlet) });
    assert.equal(report.status, 200, JSON.stringify(report.json));
    const suggestion = report.json.data.rows.find((row: { variantId: number }) => row.variantId === variantZeroCost);
    assert.equal(suggestion.reason, "below_cost");
    assert.equal(suggestion.status, "review");
    assert.equal(suggestion.currentPrice, 100);
    assert.equal(suggestion.cost, 125);
    assert.equal(suggestion.supplierChange.supplierName, "Supplier evidence");
    assert.ok(suggestion.suggestedPrice >= 178.58 && suggestion.expectedMargin >= 30);
    assert.equal(suggestion.supplierChange.previousPurchaseId, initial.purchaseId);
    assert.equal(suggestion.forecastAssumptions.horizonDays, 30);
    assert.equal(suggestion.forecastAssumptions.units, null); // A receipt alone gives no demand estimate.
    assert.ok(suggestion.onHandMargin > suggestion.replacementMargin);
    const other = await api("GET", path, undefined, { "X-Location-Id": String(locationId) });
    assert.equal(other.status, 200, JSON.stringify(other.json));
    assert.ok(other.json.data.rows.every((row: { supplierChange: { supplierId: number } | null }) =>
      row.supplierChange?.supplierId !== supplier.id));
    const reduced = await receipt(90, 5);
    await orm.transaction((tx) => checkPriceIncreasesInTx(tx, reduced));
    const result = await db.query(
      "SELECT kind, payload FROM notifications WHERE business_id = $1 AND payload->>'supplierId' = $2 ORDER BY id",
      [businessId, String(supplier.id)],
    );
    assert.deepEqual(result.rows.map((row) => [row.kind, row.payload.previousLandedCost, row.payload.landedCost, row.payload.percentChange]),
      [["price_increase", 100, 125, 25], ["price_decrease", 125, 95, -24]]);
    const ownerAlerts = await api("GET", "/api/notifications");
    assert.equal(ownerAlerts.status, 200);
    assert.equal(ownerAlerts.json.data.filter((row: { payload?: { supplierId?: number } }) =>
      row.payload?.supplierId === supplier.id).length, 2);
    const restrictedAlerts = await api("GET", "/api/notifications", undefined, { Authorization: `Bearer ${plainToken}` });
    assert.equal(restrictedAlerts.status, 200);
    assert.ok(restrictedAlerts.json.data.every((row: { payload?: { supplierId?: number } }) =>
      row.payload?.supplierId !== supplier.id));

    const simulation = await api("POST", "/api/pricing/intelligence/simulate", {
      currentPrice: suggestion.currentPrice, proposedPrice: suggestion.suggestedPrice, unitCost: suggestion.cost,
      expectedQuantity: 200, discountPercent: 0, demandChangePercent: -10, fixedSellingCost: 0,
      sellingFeePercent: 0, taxTreatment: "exclusive", vatPercent: 0,
    });
    assert.equal(simulation.status, 200, JSON.stringify(simulation.json));
    assert.equal(simulation.json.data.proposed.quantity, 180);
    assert.ok(simulation.json.data.proposed.grossMargin >= 30);
    assert.equal((await db.query("SELECT selling_price FROM product_variants WHERE id = $1", [variantZeroCost])).rows[0].selling_price, "100.00");
  });
});

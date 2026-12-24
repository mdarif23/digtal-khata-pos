import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { ensureRbacSeed } from "../rbac/seed.js";
import { connectTestDb } from "./helpers/db.js";
import { createOwnerCtx, getJson, postJson, uniqueEmail } from "./helpers/fixtures.js";
import { startTestServer } from "./helpers/server.js";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";

// Each run owns a new tenant. Compare the same commercial outcome across
// revisions without replaying a second revision's writes into a live register.
describe("checkout compatibility", {
  skip: process.env.INTEGRATION_TESTS !== "1" || !process.env.DATABASE_URL,
}, () => {
  it("rolls back a failed tender and posts one pack sale and one return despite retries", async (t) => {
    const db = await connectTestDb();
    t.after(() => db.end());
    await ensureTestTrial(db);
    await ensureRbacSeed();
    const { baseUrl, close } = startTestServer();
    t.after(close);
    const owner = await createOwnerCtx(baseUrl, "Checkout compatibility", { noLocation: true });
    const { businessId } = owner;
    await selectTestBillingPlan(db, businessId, { multiLocation: true, advancedReports: true });

    async function create(path: string, body: unknown) {
      const res = await postJson(baseUrl, owner, path, body);
      assert.equal(res.status, 201, path);
      return res.body.data;
    }
    const main = await create("/api/locations", { name: "Main store" });
    const piece = await create("/api/product/unit", { unitName: "Single piece", abbreviation: "pc" });
    const pack = await create("/api/product/unit", { unitName: "Six pack", abbreviation: "six" });
    const { productId } = await create("/api/product", {
      name: "Packaged tea", unitId: piece.value, categoryId: null, brandId: null, description: "",
      productType: "physical", hasVariants: false, trackingType: "none", supplierId: null,
      status: "active", source: "opening", imageUrl: null, imageFile: null,
      variants: [{
        sku: `TEA-${businessId}`, barcode: null, sellingPrice: 25, purchasePrice: 10,
        quantity: 18, alertQuantity: 0, batchNumber: `TEA-${businessId}`, expiryDate: null,
        isDefault: true, status: "active", imageUrl: null, imageFile: null, options: [],
      }],
    });
    const detail = await getJson(baseUrl, owner, `/api/product/${productId}`);
    assert.equal(detail.status, 200);
    const variantId = detail.body.variants[0].id;
    const conversion = await create(`/api/product/${productId}/uom`, {
      unitId: pack.value, conversionFactor: 6, isPurchaseEnabled: true, isSaleEnabled: true,
      purchasePrice: 60, salePrice: 120,
    });
    const branch = await create("/api/locations", { name: "Other branch" });
    const role = await create("/api/roles", {
      name: "No overrides", permissionKeys: ["pos.view", "pos.create_sale"],
    });
    const email = uniqueEmail("clerk");
    const password = "strong-password-123";
    await create("/api/users", {
      fullName: "Branch Clerk", email, password, roleIds: [role.id], locationIds: [main.id],
    });
    const login = await postJson(baseUrl, owner, "/api/auth/login", { email, password });
    assert.equal(login.status, 200);
    const clerk = { token: login.body.accessToken, businessId };
    const card = await create("/api/gift-cards", { initialAmount: 10 });
    await create("/api/finance/activation", {
      accounts: [{ name: "Cash Drawer", type: "cash", openingBalance: 1000 }],
      inventoryValue: 180, ownerCapital: 1000,
    });

    async function effects() {
      const { rows } = await db.query(`
        SELECT
          (SELECT count(*)::int FROM sales WHERE business_id = $1) AS invoices,
          (SELECT count(*)::int FROM sale_items WHERE business_id = $1) AS lines,
          (SELECT count(*)::int FROM sale_payments WHERE business_id = $1) AS tenders,
          (SELECT count(*)::int FROM sale_refunds WHERE business_id = $1) AS refunds,
          (SELECT count(*)::int FROM journal_entries WHERE business_id = $1
            AND source_type IN ('sale', 'sale_refund')) AS journals,
          (SELECT count(*)::int FROM inventory_movements WHERE business_id = $1
            AND variant_id = $2 AND movement_type = 'sale') AS movements,
          (SELECT sum(quantity)::int FROM inventory_stock WHERE business_id = $1
            AND variant_id = $2 AND location_id = $3) AS stock,
          (SELECT sum(quantity_remaining)::int FROM inventory_batches WHERE business_id = $1
            AND variant_id = $2 AND location_id = $3) AS remaining
      `, [businessId, variantId, main.id]);
      const balances = await getJson(baseUrl, owner, "/api/finance/accounts/balances");
      assert.equal(balances.status, 200);
      const accounts = new Map<string, number>(balances.body.rows.map(
        (r: { code: string; balance: string }) => [r.code, Number(r.balance)],
      ));
      const ledger = ["1010", "4010", "4020", "5010", "1050"].map(code => accounts.get(code) ?? 0);
      return { ...rows[0], ledger };
    }

    const request = {
      idempotencyKey: randomUUID(), saleDate: new Date().toISOString(), customerId: null,
      payments: [{ method: "cash", amount: 120, tendered: 120 }], discount: null, vatPercent: 0,
      items: [{ variantId, quantity: 1, unitPrice: 120, discount: null, uomConversionId: conversion.id }],
    };
    const before = await effects();
    assert.equal(before.stock, 18);
    const denied = await postJson(baseUrl, clerk, "/api/sales", {
      ...request, items: [{ variantId, quantity: 1, unitPrice: 25, discount: null, priceOverride: { unitPrice: 20 } }],
    }, { "X-Location-Id": String(main.id) });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.message, "You do not have permission to override prices.");
    const crossBranch = await postJson(baseUrl, clerk, "/api/sales", request, {
      "X-Location-Id": String(branch.id),
    });
    assert.equal(crossBranch.status, 403);
    assert.deepEqual(await effects(), before);

    // Redemption fails after the service inserts the stock and tender rows.
    // A corrected checkout must still be able to use the uncommitted key.
    const failed = await postJson(baseUrl, owner, "/api/sales", {
      ...request, payments: [
        { method: "cash", amount: 100, tendered: 100 },
        { method: "gift_card", amount: 20, reference: card.code },
      ],
    });
    assert.equal(failed.status, 409);
    assert.match(failed.body.message, /Insufficient gift card balance/);
    assert.deepEqual(await effects(), before);
    const lookup = await postJson(baseUrl, owner, "/api/gift-cards/lookup", { code: card.code });
    assert.equal(Number(lookup.body.data.balance), 10);

    const accepted = await postJson(baseUrl, owner, "/api/sales", request);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.message, "Sale created successfully");
    const { sale, receipt, paidAmount, dueAmount, change } = accepted.body.data;
    assert.ok(sale.id && sale.invoiceNumber);
    assert.deepEqual([sale.finalTotal, sale.paymentStatus, paidAmount, dueAmount, change], [120, "paid", 120, 0, 0]);
    assert.deepEqual([receipt.saleId, receipt.invoiceNumber, receipt.finalTotal], [sale.id, sale.invoiceNumber, 120]);
    assert.equal(receipt.items.length, 1);
    const [line] = receipt.items;
    assert.deepEqual([line.quantity, line.unitPrice, line.lineTotal, line.enteredQuantity,
      line.enteredUnitPrice, line.conversionFactor, line.enteredUnitAbbreviation], [6, 20, 120, 1, 120, 6, "six"]);
    assert.equal(receipt.payments.length, 1);
    assert.deepEqual([receipt.payments[0].method, receipt.payments[0].amount], ["cash", 120]);
    const printed = await getJson(baseUrl, owner, `/api/sales/${sale.id}/receipt`);
    assert.equal(printed.status, 200);
    assert.deepEqual(printed.body, receipt);
    const retry = await postJson(baseUrl, owner, "/api/sales", request);
    assert.equal(retry.status, 201);
    assert.equal(retry.body.data.replayed, true);
    assert.deepEqual(retry.body.data.receipt, receipt);
    const conflict = await postJson(baseUrl, owner, "/api/sales", {
      ...request, payments: [{ method: "cash", amount: 120, tendered: 150 }],
    });
    assert.equal(conflict.status, 409);
    const initial: number[] = before.ledger;
    const delta = (amounts: number[]) => amounts.map((amount, i) => initial[i]! + amount);
    const sold = await effects();
    assert.deepEqual(sold, {
      invoices: 1, lines: 1, tenders: 1, refunds: 0, journals: 1, movements: 1, stock: 12, remaining: 12,
      ledger: delta([120, -120, 0, 60, -60]),
    });

    const path = `/api/sold_products/refunds_all/${sale.id}`;
    const options = { idempotencyKey: randomUUID(), reason: "customer_request", disposition: "restock" };
    const refund = await postJson(baseUrl, owner, path, options);
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.deepEqual([refund.body.refundTotal, refund.body.payoutAmount, refund.body.receivableReduction], [120, 120, 0]);
    const repeated = await postJson(baseUrl, owner, path, options);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.replayed, true);
    assert.equal(repeated.body.refundId, refund.body.refundId);
    assert.deepEqual(await effects(), {
      ...sold, refunds: 1, journals: 2, stock: 18, remaining: 18, ledger: delta([0, -120, 120, 0, 0]),
    });
  });
});

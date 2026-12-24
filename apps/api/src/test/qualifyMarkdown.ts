import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { qualifyTenders } from "./qualifyTenders.js";

// The web owner approves a batch price. Both installed platforms must charge
// the same tax and net price, and refund the originally purchased batch.
export async function qualifyMarkdown({
  sql, api, reg, call, drawer, businessId, locationId, platform, env,
}: Parameters<typeof qualifyTenders>[0]) {
  const flags = { ...env };
  try {
    Object.assign(env, {
      nativeAdvanced: true, nativeCash: true, nativePricing: true, nativeReturns: true,
      windowsTracking: platform === "windows", androidTracking: platform === "android",
    });
    const rights = (await call({ action: "status" })).data;
    if (!rights.tenders) return; // Original optional schemas have no reviewed cash action.
    assert.equal(rights.trackedTenders, true);
    assert.equal(rights.pricingReview, true);
    const shiftId = (await reg({ action: "open", drawer, amount: 0, key: randomUUID() })).data.shiftId;
    assert.ok(shiftId);
    const web = async (path: string, body?: unknown) => {
      const res = await api(path, body);
      assert.equal(res.status, 200, path + " " + JSON.stringify(res.data));
      return res.data;
    };
    const ok = async (body: unknown) => {
      const res = await call(body);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      return res.data;
    };
    const variantId = (await sql.query(`WITH p AS (
      INSERT INTO products(business_id,name,status,tracking_type)
      VALUES($1,'Markdown tea','active','batch') RETURNING id)
      INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
      SELECT $1,id,'markdown-'||id,'active',10 FROM p RETURNING id`, [businessId])).rows[0].id;
    await sql.query(`INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity)
      VALUES($1,$2,$3,10)`, [businessId, locationId, variantId]);
    const lots = await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,
      purchase_price,quantity_received,quantity_remaining,expiry_date)
      SELECT $1,$2,$3,'MD-'||$3::int::text||'-'||n,4,5,5,current_date+10+n
      FROM generate_series(1,2) n RETURNING id`, [businessId, locationId, variantId]);
    const batchId = lots.rows[1].id;
    const stock = async () => (await sql.query(`SELECT quantity_remaining::float8 AS units FROM inventory_batches
      WHERE business_id=$1 AND location_id=$2 AND variant_id=$3 ORDER BY expiry_date`,
      [businessId, locationId, variantId])).rows.map(row => row.units);
    const taxId = (await sql.query(`INSERT INTO tax_rates(business_id,name,rate,is_inclusive,is_active)
      VALUES($1,'Batch VAT '||$2,10,false,true) RETURNING id`, [businessId, platform])).rows[0].id;
    await sql.query(`INSERT INTO product_taxes(product_id,tax_rate_id)
      SELECT product_id,$2 FROM product_variants WHERE id=$1`, [variantId, taxId]);
    const path = "inventory/batches/" + batchId + "/markdowns";
    const { today, until } = await web(path);
    const { id } = await web(path, {
      action: "propose", startsOn: today, endsOn: until, price: 9, reason: "Short dated stock",
    });
    const line = { variantId, quantity: 2, uomConversionId: null, batchId };
    const preview = {
      action: "previewPricing", shiftId, items: [line], customerId: null, vatPercent: 7, markdownId: id,
    };
    assert.equal((await call(preview)).status, 409);
    await web(path, { action: "approve", id });
    assert.equal((await call({ ...preview, items: [{ ...line, batchId: lots.rows[0].id }] })).status, 409);
    assert.equal((await call({ ...preview, discount: { type: "fixed", value: 1 } })).status, 409);
    const discovery = await ok({ ...preview, markdownId: undefined });
    assert.deepEqual(discovery.markdown, { id, price: 9 });
    assert.equal(discovery.total, 22);
    const quote = await ok(preview);
    const browser = await web("sales/quote", { items: [{ ...line, markdownId: id }], vatPercent: 7 });
    // Product VAT wins over the manual rate. Do not tax the discounted BDT 18 twice.
    assert.deepEqual([browser.finalTotal, browser.vat, browser.usesTaxRules], [19.8, 1.8, true]);
    assert.deepEqual([quote.total, quote.vat, quote.usesTaxRules], [browser.finalTotal, browser.vat, true]);
    const order = {
      ...preview, action: "tenders", key: randomUUID(), total: quote.total, cash: quote.total,
      tenders: [], pricingReview: quote.review,
    };
    await sql.query("UPDATE tax_rates SET rate=11 WHERE id=$1", [taxId]);
    assert.equal((await call(order)).status, 409);
    await sql.query("UPDATE tax_rates SET rate=10 WHERE id=$1", [taxId]);
    assert.deepEqual(await stock(), [5, 5]);
    const paid = await ok({ ...order, pricingReview: (await ok(preview)).review });
    assert.deepEqual(await ok({ action: "recover", key: order.key, tenders: true }), paid);
    assert.deepEqual(await stock(), [5, 3]);
    const sale = await sql.query(`SELECT s.final_total::float8 AS total, s.vat::float8 AS vat,
      s.due_amount::float8 AS due, a.quantity::float8 AS units, p.amount::float8 AS cash
      FROM sales s JOIN sale_items i ON i.sale_id=s.id JOIN batch_markdown_allocations a ON a.sale_item_id=i.id
      JOIN sale_payments p ON p.sale_id=s.id AND p.payment_method='cash'
      WHERE s.business_id=$1 AND s.id=$2 AND a.markdown_id=$3`, [businessId, paid.saleId, id]);
    assert.deepEqual(sale.rows, [{ total: 19.8, vat: 1.8, due: 0, units: 2, cash: 19.8 }]);
    const retry = { ...order, key: randomUUID(), pricingReview: (await ok(preview)).review };
    await web(path, { action: "cancel", id });
    assert.equal((await call(retry)).status, 409);
    assert.deepEqual(await stock(), [5, 3]);

    const pin = "142857";
    await web("manager-approval/pin", { pin });
    const original = await ok({ action: "lookup", invoice: paid.invoice });
    const request = {
      action: "return", key: randomUUID(), shiftId, pin, reason: "One unopened item",
      invoice: paid.invoice, saleId: paid.saleId, saleItemId: original.lines[0].saleItemId,
      quantity: 1, refundMethod: "cash", disposition: "restock",
    };
    const partial = await ok(request);
    assert.equal(partial.cashOut, 9.9);
    assert.deepEqual(await ok({ action: "recover", key: request.key }), partial);
    assert.deepEqual(await ok(request), partial);
    assert.equal((await call({ ...request, key: randomUUID(), quantity: 2 })).status, 409);
    assert.deepEqual(await stock(), [5, 4]);
    const after = (await web(path)).offers[0];
    assert.deepEqual([after.units, after.retainedPercent], [1, 50]);
    const close = await reg({ action: "close", shiftId, key: randomUUID(), amount: 9.9 });
    assert.equal(close.data.difference, 0, JSON.stringify(close.data));
  } finally {
    Object.assign(env, flags);
  }
}

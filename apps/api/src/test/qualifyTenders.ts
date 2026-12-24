import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";

type Response = Promise<{ status: number; data: any }>;
type Context = {
  sql: pg.Client;
  api: (path: string, body: unknown) => Response;
  reg: (body: unknown) => Response;
  call: (body: unknown) => Response;
  drawer: number;
  businessId: number;
  locationId: number;
  platform: string;
  env: typeof import("../config/env.js").env;
};

// Called by each installed session fixture after its original shift is
// reconciled. Older optional schemas must keep the original payment paths.
export async function qualifyTenders({
  sql, api, reg, call, drawer, businessId, locationId, platform, env,
}: Context) {
  const rights = (await call({ action: "status" })).data;
  if (!(await sql.query(`SELECT 1 FROM pg_constraint
    WHERE conrelid=to_regclass('native_trade_operations')
    AND conname='native_trade_customer_action_check'
    AND pg_get_constraintdef(oid) LIKE '%''tenders''%'`)).rowCount) {
    assert.equal(rights.tenders, false);
    assert.equal(rights.gift_card, false);
    return;
  }
  assert.equal(rights.tenders, true);
  assert.equal(rights.gift_card, true);
  const shiftId = (await reg({ action: "open", drawer, amount: 0, key: randomUUID() })).data.shiftId;
  assert.ok(shiftId);
  const customerId = (await sql.query(`INSERT INTO customers(business_id,name,phone)
    VALUES($1,'Mixed tenders',$2) RETURNING id`,
    [businessId, platform === "android" ? "01700000821" : "01700000822"])).rows[0].id;
  const variantId = (await sql.query(`WITH p AS (
      INSERT INTO products(business_id,name,status) VALUES($1,'Gift item','active') RETURNING id)
    INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
    SELECT $1,p.id,'gift-item-'||p.id,'active',20 FROM p RETURNING id`, [businessId])).rows[0].id;
  await sql.query(`INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity)
    VALUES($1,$2,$3,10)`, [businessId, locationId, variantId]);
  await sql.query(`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,
    purchase_price,quantity_received,quantity_remaining)
    VALUES($1,$2,$3,'GIFT-'||$3::int::text,5,10,10)`, [businessId, locationId, variantId]);
  const stock = async () => Number((await sql.query(
    "SELECT quantity FROM inventory_stock WHERE variant_id=$1 AND location_id=$2",
    [variantId, locationId])).rows[0].quantity);
  const issue = async (initialAmount: number) => {
    const issued = await api("gift-cards", { initialAmount });
    assert.equal(issued.status, 201);
    return issued.data as { id: number; code: string };
  };
  const balance = async (cardId: number) => (await sql.query(
    "SELECT sum(amount)::float8 AS balance FROM gift_card_transactions WHERE gift_card_id=$1",
    [cardId])).rows[0].balance;
  const gift = (code: string, amount = 20) => ({ method: "gift_card", code, amount });
  const order = {
    action: "tenders", shiftId, items: [{ variantId, quantity: 1, uomConversionId: null }],
    customerId: null, total: 20, cash: 0,
  };
  const unavailable = await issue(19.99);
  const card = await issue(20);
  const standalone = { ...order, key: randomUUID(), tenders: [gift(card.code)] };
  assert.equal((await call({ ...standalone, tenders: [gift(unavailable.code)] })).status, 409);
  assert.equal(await balance(unavailable.id), 19.99);
  for (const fields of ["status='inactive'", "status='active',expires_at=now()-interval '1 minute'"]) {
    await sql.query("UPDATE gift_cards SET " + fields + " WHERE id=$1", [card.id]);
    assert.equal((await call(standalone)).status, 409);
  }
  await sql.query("UPDATE gift_cards SET expires_at=null WHERE id=$1", [card.id]);
  Object.assign(env, { nativeCustomerPayments: false });
  assert.equal((await call(standalone)).status, 403);
  Object.assign(env, { nativeCustomerPayments: true });
  for (const tenders of [
    [gift(card.code, 10), gift(unavailable.code, 10)],
    [gift(card.code, 19.99)],
    [gift(card.code, 20.01)],
    [gift("short")],
    [{ method: "card", amount: 20, reference: "not-a-capture" }],
    [{ method: "bangla_qr", amount: 20, reference: "not-a-capture" }],
    [{ method: "due", amount: 20 }],
  ]) assert.equal((await call({ ...standalone, tenders })).status, 400);
  assert.equal(await stock(), 10);
  const race = await Promise.all([call(standalone), call({ ...standalone, key: randomUUID() })]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const paid = race.find(r => r.status === 200)!.data;
  assert.deepEqual(paid.tenders, [{ method: "gift_card", amount: 20 }]);
  assert.equal(await balance(card.id), 0);
  assert.equal(await stock(), 9);
  const equivalent = gift(card.code.replaceAll("-", " ").toLowerCase());
  assert.deepEqual((await call({ ...standalone, key: paid.key, tenders: [equivalent] })).data, paid);
  assert.equal((await call({ ...standalone, key: paid.key, tenders: [gift(unavailable.code)] })).status, 409);

  const second = await issue(11.25);
  await sql.query(`INSERT INTO customer_credits(business_id,customer_id,amount,source_type)
    VALUES($1,$2,14.75,'manual')`, [businessId, customerId]);
  await sql.query(`INSERT INTO loyalty_ledger(business_id,customer_id,points,source_type)
    VALUES($1,$2,2,'manual')`, [businessId, customerId]);
  await sql.query(`INSERT INTO loyalty_points_batches(business_id,customer_id,points_original,points_remaining)
    VALUES($1,$2,2,2)`, [businessId, customerId]);
  const credit = { method: "store_credit", amount: 4.75 };
  const points = { method: "loyalty_points", amount: 4, points: 2 };
  const due = { method: "due", amount: 5 };
  const noncash = {
    ...order, customerId, key: randomUUID(),
    tenders: [gift(second.code, 6.25), credit, points, due],
  };
  Object.assign(env, { nativeSplit: false });
  assert.equal((await call(noncash)).status, 403);
  Object.assign(env, { nativeSplit: true });
  await sql.query("UPDATE loyalty_programs SET redeem_value=3 WHERE business_id=$1", [businessId]);
  assert.equal((await call(noncash)).status, 409);
  // 6.01 / 3 rounds to two points, but two points are worth exactly 6.00.
  assert.equal((await call({ ...noncash,
    tenders: [gift(second.code, 4.24), credit, { ...points, amount: 6.01 }, due],
  })).status, 409);
  await sql.query("UPDATE loyalty_programs SET redeem_value=2 WHERE business_id=$1", [businessId]);
  // A failed final gift-card debit must roll back points and credit as well.
  assert.equal((await call({ ...noncash, tenders: [gift(card.code, 6.25), credit, points, due] })).status, 409);
  assert.equal(await stock(), 9);
  const [first, replay] = await Promise.all([call(noncash), call(noncash)]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(first.data, replay.data);
  assert.equal(first.data.due, 5);
  assert.deepEqual(first.data.tenders, [{ method: "gift_card", amount: 6.25 }, credit, points, due]);
  assert.equal(await balance(second.id), 5);
  const invoice = await sql.query(`SELECT invoice_number, final_total::float8 total, due_amount::float8 due
    FROM sales WHERE business_id=$1 AND id=$2`, [businessId, first.data.saleId]);
  assert.deepEqual(invoice.rows, [{ invoice_number: first.data.invoice, total: 20, due: 5 }]);
  const entries = await sql.query(`SELECT payment_method AS method, amount::float8 amount, reference
    FROM sale_payments WHERE sale_id=$1 ORDER BY payment_method::text`, [first.data.saleId]);
  assert.deepEqual(entries.rows, [
    { method: "gift_card", amount: 6.25, reference: null },
    { method: "loyalty_points", amount: 4, reference: null },
    { method: "store_credit", amount: 4.75, reference: null },
  ]);
  Object.assign(env, { nativeReturns: true, nativeCustomerPayments: false });
  assert.equal((await call({ action: "recover", key: noncash.key })).status, 409);
  assert.deepEqual((await call({ action: "recover", key: noncash.key, tenders: true })).data, first.data);
  const review = await call({ action: "lookup", invoice: first.data.invoice });
  assert.equal(review.data.review, "tender");
  assert.deepEqual(review.data.lines, []);
  Object.assign(env, { nativeCustomerPayments: true });

  const mixed = await call({ ...order, key: randomUUID(), customerId, cash: 5,
    tenders: [gift(second.code, 5), { method: "store_credit", amount: 10 }] });
  assert.equal(mixed.status, 200, JSON.stringify(mixed.data));
  assert.equal(mixed.data.cash, 5);
  assert.equal(mixed.data.due, 0);
  assert.equal(await balance(second.id), 0);
  const cash = await call({ ...order, key: randomUUID(), cash: 20, tenders: [] });
  assert.equal(cash.status, 400, JSON.stringify(cash.data));
  assert.equal(await stock(), 7);
  const saved = await sql.query(`SELECT o.receipt, a.metadata FROM native_trade_operations o
    JOIN audit_log a ON a.business_id=o.business_id AND a.request_id=o.op::text
    WHERE o.shift_id=$1 AND a.action='sale.native_tenders'`, [shiftId]);
  assert.equal(saved.rowCount, 3);
  for (const {code} of [card, second]) {
    assert.ok(!JSON.stringify(saved.rows).replaceAll("-", "").includes(code.replaceAll("-", "")));
  }
  const ledger = await sql.query(`SELECT
    (SELECT sum(amount)::float8 FROM customer_credits WHERE customer_id=$1) AS credit,
    (SELECT sum(points)::float8 FROM loyalty_ledger WHERE customer_id=$1) AS points`, [customerId]);
  assert.deepEqual(ledger.rows, [{ credit: 0, points: 0 }]);
  const close = await reg({ action: "close", shiftId, key: randomUUID(), amount: 5 });
  assert.equal(close.data.difference, 0, JSON.stringify(close.data));
}

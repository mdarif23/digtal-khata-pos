import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, beforeEach, describe, it } from "node:test";
import { sql, type SQL } from "drizzle-orm";
import { db, pool } from "../db/schema/index.js";
import { getCustomerCreditSummary } from "../modules/customers/customers.service.js";
import {
  getCustomerDueBalances, getCustomerDueRows, getCustomerLedger,
  getDueManagementSummary, recordCustomerPayment,
} from "../modules/dueManagement/dueManagement.service.js";

const enabled = process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("refunds and customer receivables", { skip: !enabled }, () => {
  let business: number, customer: number, location: number;

  async function insert(query: SQL) {
    return (await db.execute<{ id: number }>(query)).rows[0]!.id;
  }

  beforeEach(async () => {
    const dbName = await db.execute<{ name: string }>(sql`SELECT current_database() AS name`);
    assert.equal(dbName.rows[0]?.name, "ezpos_test", "Only the disposable integration database is allowed");
    const key = randomUUID();
    const actor = await insert(sql`INSERT INTO users (email,password_hash,full_name)
      VALUES (${key + "@example.invalid"},'fixture','Refund fixture') RETURNING id`);
    business = await insert(sql`INSERT INTO businesses (slug,name,created_by_user_id)
      VALUES (${key},'Refund fixture',${actor}) RETURNING id`);
    location = await insert(sql`INSERT INTO locations (business_id,name,is_default)
      VALUES (${business},'Main',true) RETURNING id`);
    customer = await insert(sql`INSERT INTO customers (business_id,name,credit_limit)
      VALUES (${business},'Customer',200) RETURNING id`);
  });
  after(async () => { await pool.end(); });

  async function sale(total: number, paid: number, due: number, exchangeOf: number | null = null) {
    const id = await insert(sql`INSERT INTO sales
      (business_id,location_id,customer_id,final_total,due_amount,payment_status,exchange_of_sale_id)
      VALUES (${business},${location},${customer},${total},${due},${due ? "partial" : "paid"},${exchangeOf}) RETURNING id`);
    if (paid) await db.execute(sql`INSERT INTO sale_payments
      (business_id,sale_id,customer_id,payment_method,amount) VALUES (${business},${id},${customer},'cash',${paid})`);
    return id;
  }

  async function refund(id: number, total: number, reduced: number, method: string | null, payout?: string) {
    const refundId = await insert(sql`INSERT INTO sale_refunds
      (business_id,location_id,sale_id,refund_total,receivable_reduction,refund_method)
      VALUES (${business},${location},${id},${total},${reduced},${method}) RETURNING id`);
    async function leg(kind: string, amount: number, sequence: number) {
      await db.execute(sql`INSERT INTO sale_refund_allocations
        (business_id,refund_id,sequence,kind,amount,status)
        VALUES (${business},${refundId},${sequence},${kind},${amount},'completed')`);
    }
    if (reduced) await leg("receivable", reduced, 1);
    if (payout) await leg(payout, total - reduced, 2);
    return refundId;
  }

  it("keeps cash and wallet payouts separate from receivables and never hides a later invoice", async () => {
    const original = await sale(370, 370, 0);
    const cash = await refund(original, 100, 0, "original_tenders", "cash");
    const wallet = await refund(await sale(120, 120, 0), 120, 0, "store_credit", "store_credit");
    const unpaid = await refund(await sale(120, 0, 0), 120, 120, null);
    const mixed = await refund(await sale(100, 60, 0), 80, 40, "cash", "cash");
    const open = await sale(113.40, 50, 63.40);
    const summary = await getDueManagementSummary(business, { overdueDays: 30 });
    assert.deepEqual([summary.customerOutstanding, summary.customersWithDue], [63.40, 1]);
    const balances = await getCustomerDueBalances(business);
    assert.deepEqual(balances.map(row => [row.balance, row.openInvoices]), [[63.40, 1]]);
    const settled = await getCustomerDueRows(business, { status: "paid", overdueDays: 30 });
    assert.equal(settled.length, 4);
    assert.ok(settled.every(row => row.status === "paid" && row.outstandingAmount === 0));
    assert.equal(settled.find(row => row.saleId === original)?.refundAmount, 100);
    const ledger = await getCustomerLedger(business, customer, {});
    const credits = new Map(ledger.transactions.filter(t => t.type === "refund").map(t => [t.relatedId, t.credit]));
    assert.deepEqual([cash, wallet, unpaid, mixed].map(id => credits.get(id)), [0, 0, 120, 40]);
    assert.equal(ledger.totals.closing, 63.40);
    assert.equal((await getCustomerCreditSummary(business, customer)).available, 136.60);
    await assert.rejects(recordCustomerPayment(business, { saleId: original, amount: 1, paymentMethod: "cash" }), /already settled/);
    await assert.rejects(recordCustomerPayment(business, { saleId: open, amount: 63.41, paymentMethod: "cash" }), /exceeds/);
  });

  it("preserves legacy reductions and fully funded exchanges", async () => {
    const legacy = await sale(100, 70, 0);
    const first = await refund(legacy, 10, 0, null);
    const second = await refund(legacy, 50, 0, "cash");
    const original = await sale(200, 200, 0);
    const exchange = await refund(original, 100, 0, null, "exchange_credit");
    const replacement = await sale(120, 20, 0, original);
    const ledger = await getCustomerLedger(business, customer, {});
    const credits = new Map(ledger.transactions.filter(t => t.type === "refund").map(t => [t.relatedId, t.credit]));
    assert.deepEqual([first, second, exchange].map(id => credits.get(id)), [10, 20, 0]);
    assert.equal(ledger.transactions.find(t => t.type === "invoice" && t.relatedId === replacement)?.credit, 100);
    assert.equal(ledger.totals.closing, 0);
    assert.equal((await getCustomerCreditSummary(business, customer)).outstanding, 0);
  });
});

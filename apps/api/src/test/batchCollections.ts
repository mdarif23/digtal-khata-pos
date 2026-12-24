import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";

type Reply = Promise<{ status: number; data: any }>;
type Terminal = (body: unknown) => Reply;

// Each platform starts this check with BDT 20 outstanding and 145 in the drawer.
export async function exerciseBatchCollection({
  call,
  other,
  api,
  sql,
  businessId,
  locationId,
  customerId,
  shiftId,
  platform,
  saleId,
}: {
  call: Terminal;
  other: Terminal;
  api: (path: string) => Reply;
  sql: pg.Client;
  businessId: number;
  locationId: number;
  customerId: number;
  shiftId: number;
  platform: string;
  saleId: number;
}) {
  const { env } = await import("../config/env.js");
  const original = env.nativeCollections;
  const invoice = "NEXT-" + platform;
  const created = await sql.query(
    `INSERT INTO sales(business_id,location_id,customer_id,status,invoice_number,purchase_date,
       subtotal,final_total,due_amount,payment_status)
     VALUES($1,$2,$3,'completed',$4,now(),12.35,12.35,12.35,'unpaid') RETURNING id`,
    [businessId, locationId, customerId, invoice],
  );
  const secondId: number = created.rows[0].id;
  const first = { saleId, balance: 20, amount: 20 };
  const second = { saleId: secondId, balance: 12.35, amount: 5 };
  const cmd = {
    action: "collect",
    shiftId,
    customerId,
    key: randomUUID(),
    amount: 25,
    allocations: [first, second],
  };
  assert.equal(
    (await call({ action: "status" })).data.rights.collectBatch,
    true,
  );
  assert.equal(
    (await call({ ...cmd, allocations: [first, first], amount: 40 })).status,
    400,
  );
  assert.equal((await call({ ...cmd, amount: 24.99 })).status, 400);
  assert.equal(
    (await call({ ...cmd, allocations: [second, first] })).status,
    400,
  );
  assert.equal(
    (await call({ ...cmd, reference: "typed-reference" })).status,
    400,
  );
  assert.equal(
    (await call({ ...cmd, customerId: customerId + 1 })).status,
    409,
  );
  assert.equal(
    (await call({ ...cmd, allocations: [first, { ...second, balance: 12 }] }))
      .status,
    409,
  );
  try {
    Object.assign(env, { nativeCollections: false });
    assert.equal(
      (await call({ action: "status" })).data.rights.collectBatch,
      false,
    );
    assert.equal((await call(cmd)).status, 403);
  } finally {
    Object.assign(env, { nativeCollections: original });
  }

  // The second invoice's cached balance looks valid, but its ledger disagrees.
  // A failure after posting the first leg must roll back drawer and payment.
  await sql.query("UPDATE sales SET due_amount=12 WHERE id=$1", [secondId]);
  try {
    assert.equal(
      (await call({ ...cmd, allocations: [first, { ...second, balance: 12 }] }))
        .status,
      409,
    );
    assert.equal((await api("sessions/current")).data.expectedCash, 145);
    assert.equal(
      (await sql.query("SELECT FROM sale_payments WHERE sale_id=$1", [saleId]))
        .rowCount,
      1,
    );
    assert.equal(
      (
        await sql.query("SELECT FROM sale_payments WHERE sale_id=$1", [
          secondId,
        ])
      ).rowCount,
      0,
    );
  } finally {
    await sql.query("UPDATE sales SET due_amount=12.35 WHERE id=$1", [
      secondId,
    ]);
  }

  const [one, two] = await Promise.all([call(cmd), call(cmd)]);
  assert.equal(one.status, 200, JSON.stringify(one));
  assert.deepEqual(one, two);
  const recovery = { action: "recover", key: cmd.key };
  assert.equal((await other(recovery)).status, 409);
  assert.deepEqual(await call(recovery), one);
  assert.equal(
    (await call({ ...cmd, allocations: [second, first] })).status,
    409,
  );
  assert.equal((await call({ ...cmd, key: randomUUID() })).status, 409);
  assert.equal(one.data.amount, 25);
  const payments = await sql.query(
    `SELECT p.sale_id AS "saleId", p.id AS "paymentId", s.invoice_number AS invoice,
      p.amount::float8 AS amount, s.due_amount::float8 AS remaining
     FROM sale_payments p
     JOIN sales s ON s.id=p.sale_id AND s.business_id=p.business_id
     JOIN register_transactions r ON r.reference_type='sale_payment' AND r.reference_id=p.id
       AND r.session_id=$1 AND r.business_id=p.business_id AND r.amount=p.amount
     WHERE p.business_id=$2 AND p.payment_method='cash' AND p.idempotency_key IN ($3,$4)
     ORDER BY p.sale_id`,
    [shiftId, businessId, cmd.key + ":" + saleId, cmd.key + ":" + secondId],
  );
  assert.equal(payments.rowCount, 2);
  assert.deepEqual(one.data.allocations, payments.rows);
  assert.equal(payments.rows[0].remaining, 0);
  assert.equal(payments.rows[1].remaining, 7.35);
  assert.equal((await api("sessions/current")).data.expectedCash, 170);
  const ledger = (await api("due-management/customers")).data;
  assert.equal(
    ledger.find((row: { saleId: number }) => row.saleId === secondId)
      ?.outstandingAmount,
    7.35,
  );
}

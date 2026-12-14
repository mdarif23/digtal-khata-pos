import assert from "node:assert/strict";
import { it } from "node:test";
import { bookSteadfast, checkSteadfast, checkSteadfastReturn, steadfastWebhookSchema } from "./steadfast.client.js";

const auth = { apiKey: "fixture", secretKey: "fixture-only" };
const order = { invoice: "TEST-842", recipient_name: "Fixture", recipient_phone: "01700000000",
  recipient_address: "Test street", cod_amount: 240 };

it("books only a matching courier invoice and keeps uncertain bookings in review", async t => {
  const consignment = { invoice: order.invoice, consignment_id: 106, tracking_code: "TEST-42" };
  const replies = [
    Response.json({ status: 200, consignment }),
    Response.json({ status: 200, consignment: { ...consignment, cod_amount: "240.00" } }),
    Response.json({ status: 200, consignment: { ...consignment, cod_amount: 239 } }),
    new Response("unknown", { status: 502 }),
    Response.json({ status: 200, consignment: { ...consignment, invoice: "OTHER" } }),
    Response.json({ errors: { invoice: ["already exists"] } }, { status: 422 }),
    Response.json({ errors: { cod_amount: ["invalid"] } }, { status: 422 }),
    new Response(null, { status: 403 }),
  ];
  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    assert.equal(new URL(target).pathname, "/api/v1/create_order");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("Api-Key"), auth.apiKey);
    assert.deepEqual(JSON.parse(String(init.body)), order);
    return replies.shift()!;
  });
  for (const expected of ["booked", "booked", "review", "review", "review", "review", "rejected", "rejected"]) {
    assert.equal((await bookSteadfast(auth, order)).kind, expected);
  }
});

it("handles absent tracking, unavailable status and the courier's legacy return spelling", async t => {
  const replies = [new Response(null, { status: 404 }), Response.json({ status: 500 }),
    Response.json({ status: 200, delivery_status: "partial_delivered", return_status: "partial_delivered_return_proccessing" })];
  t.mock.method(globalThis, "fetch", async () => replies.shift()!);
  const reference = { invoice: order.invoice, consignmentId: "106" };
  assert.equal(await checkSteadfast(auth, reference), null);
  await assert.rejects(checkSteadfast(auth, reference), /unavailable/);
  assert.equal(await checkSteadfastReturn(auth, "106", order.invoice), "partial_delivered_return_processing");
  const event = steadfastWebhookSchema.parse({ invoice: order.invoice, consignment_id: 106,
    status: "Partial Delivered", updated_at: "2026-12-13 15:00:00" });
  assert.equal(event.updated_at.toISOString(), "2026-12-13T09:00:00.000Z");
  assert.equal(event.status, "partial_delivered");
});

it("never applies another parcel's delivery or return status", async t => {
  const ref = { invoice: order.invoice, consignmentId: "106" };
  let patch: object = {};
  t.mock.method(globalThis, "fetch", async () => Response.json({
    status: 200, delivery_status: "Partial Delivered", return_status: "Partial Delivered Return Received",
    invoice: ref.invoice, consignment_id: 106, ...patch,
  }));
  assert.equal(await checkSteadfast(auth, ref), "partial_delivered");
  assert.equal(await checkSteadfastReturn(auth, "106", order.invoice), "partial_delivered_return_received");
  patch = { invoice: "OTHER" };
  await assert.rejects(checkSteadfast(auth, ref), /unavailable/);
  await assert.rejects(checkSteadfastReturn(auth, "106", order.invoice), /unavailable/);
  patch = { consignment_id: 107 };
  await assert.rejects(checkSteadfast(auth, ref), /unavailable/);
  await assert.rejects(checkSteadfastReturn(auth, "106", order.invoice), /unavailable/);
});

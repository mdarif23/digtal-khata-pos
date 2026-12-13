import { it } from "node:test";
import assert from "node:assert/strict";
import { sslcommerzProviderFor } from "../../services/payments/sslcommerzProvider.js";
import { matchesGatewayInvoice } from "./checkout-policy.js";

// Keep the real adapter but replace HTTP entirely. No merchant or database is contacted.
const adapter = sslcommerzProviderFor({
  storeId: "fixture",
  storePassword: "fixture-only",
  sandbox: true,
});
const payment = {
  amount: 525.5,
  currency: "BDT",
  idempotencyKey: "example-invoice",
};
it("constructs a sandbox checkout with server terms and callback links", async (t) => {
  const links = {
    success: "https://example.invalid/success",
    fail: "https://example.invalid/fail",
    cancel: "https://example.invalid/cancel",
  };
  const ipnUrl = "https://example.invalid/ipn";
  t.mock.method(
    globalThis,
    "fetch",
    async (target: string, init: RequestInit) => {
      assert.equal(new URL(target).hostname, "sandbox.sslcommerz.com");
      assert.equal(init.method, "POST");
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get("total_amount"), "525.50");
      assert.equal(form.get("currency"), "BDT");
      assert.equal(form.get("tran_id"), payment.idempotencyKey);
      for (const [key, url] of Object.entries({ ...links, ipn: ipnUrl }))
        assert.equal(form.get(key + "_url"), url);
      return Response.json({
        status: "SUCCESS",
        GatewayPageURL: "https://example.invalid/checkout",
        sessionkey: "example",
      });
    },
  );
  const session = await adapter.initiateSession({
    tranId: payment.idempotencyKey,
    amount: payment.amount,
    currency: payment.currency,
    urls: links,
    ipnUrl,
    description: "Fixture",
    customer: { name: "Example", email: "sample@example.invalid" },
  });
  assert.equal(session.gatewayUrl, "https://example.invalid/checkout");
});
it("checks provider validation against the original invoice before granting access", async (t) => {
  const valid = {
    status: "VALID",
    val_id: "fixture",
    tran_id: payment.idempotencyKey,
    currency: "BDT",
    amount: "525.50",
  };
  let body: unknown = valid;
  t.mock.method(globalThis, "fetch", async (target: URL) => {
    assert.equal(target.hostname, "sandbox.sslcommerz.com");
    assert.equal(target.searchParams.get("val_id"), "fixture");
    return Response.json(body);
  });
  const check = async () =>
    matchesGatewayInvoice(
      await adapter.verifyPayment({ valId: "fixture" }),
      payment,
    );
  assert.equal(await check(), true);
  for (const patch of [
    { status: "FAILED" },
    { amount: null },
    { amount: "N/A" },
    { amount: "500" },
    { currency: "USD" },
    { tran_id: "unrelated" },
  ]) {
    body = { ...valid, ...patch };
    assert.equal(await check(), false);
  }
});
it("does not approve unavailable or malformed validation responses", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("unavailable", { status: 503 }),
  );
  const result = await adapter.verifyPayment({ valId: "fixture" });
  assert.equal(result.valid, false);
  assert.equal(matchesGatewayInvoice(result, payment), false);
});

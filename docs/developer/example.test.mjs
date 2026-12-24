import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("printed Node demo uses a sandbox quote, exact reviewed fields and order readback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ezpos-doc-demo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await copyFile(new URL("./checkout.mjs", import.meta.url), join(dir, "checkout.mjs"));
  await copyFile(
    new URL("../../apps/website/public/ezpos-storefront.mjs", import.meta.url),
    join(dir, "ezpos-storefront.mjs"),
  );
  process.env.EZPOS_KEY = "fixture-only";
  process.env.EZPOS_ORIGIN = "https://fixture.invalid";
  let n = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = ["quote", "orders", "orders/7"][n++];
    assert.equal(url, process.env.EZPOS_ORIGIN + "/api/v2/storefront/" + path);
    assert.equal(init.headers["X-Ezpos-Environment"], "sandbox");
    assert.equal(init.headers.Authorization, "Bearer fixture-only");
    if (n === 1) assert.deepEqual(JSON.parse(init.body).lines, [{ variantId: 1, quantity: 2 }]);
    if (n === 2) {
      const order = JSON.parse(init.body);
      assert.equal(order.reviewedTotal, 500);
      assert.equal(order.quoteToken, "sample-quote");
      assert.equal(init.headers["Idempotency-Key"], "demo-order-01");
    }
    const data = [
      { total: 500, currency: "BDT", quoteToken: "sample-quote" },
      { orderId: 7 },
      { id: 7, paymentStatus: "unpaid" },
    ][n - 1];
    return Response.json({ success: true, sandbox: true, data });
  });
  await import(pathToFileURL(join(dir, "checkout.mjs")));
  assert.equal(n, 3);
});

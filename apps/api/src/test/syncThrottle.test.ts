import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { verifyReleaseReplies } from "../sync/cash.js";
import { CloudSyncError, runSweep, SyncCloudClient } from "../sync/sync.agent.js";

test("one throttle pauses every stream on this client, then expires", async t => {
  let now = 100;
  let requests = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    if (requests === 1) return new Response("", { status: 429, headers: { "Retry-After": "12" } });
    return Response.json({ data: { terminal: { id: 1 }, cashReleaseBatch: requests === 3 ? 1 : undefined } });
  });
  const shop = new SyncCloudClient("https://sync.example.test", 1, "synthetic");
  const throttled = (e: unknown) => e instanceof CloudSyncError && e.status === 429;
  await assert.rejects(shop.cash({}), throttled);
  assert.equal(shop.retryInMs, 12_000);
  now += 11_999;
  await runSweep(shop);
  await assert.rejects(shop.bootstrap(), throttled);
  await assert.rejects(shop.send([]), throttled);
  await assert.rejects(shop.releases({}), throttled);
  await assert.rejects(shop.work({}), throttled);
  assert.equal(requests, 1);
  const other = new SyncCloudClient("https://sync.example.test", 2, "synthetic");
  await other.cash({});
  assert.equal(requests, 2);
  now++;
  assert.equal(shop.supportsReleaseBatch, false);
  await shop.bootstrap();
  assert.equal(shop.supportsReleaseBatch, true);
  await shop.bootstrap();
  assert.equal(shop.supportsReleaseBatch, false, "a rollback must restore individual uploads");
});

test("a missing retry header uses a finite pause even with a non-JSON response", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("slow down", { status: 429 }));
  const shop = new SyncCloudClient("https://sync.example.test", 1, "synthetic");
  await assert.rejects(shop.bootstrap(), CloudSyncError);
  assert.ok(shop.retryInMs > 0 && shop.retryInMs <= 60_000);
});

test("release confirmations must match the entire batch, regardless of reply order", () => {
  const batch = [1, 2].map(n => ({
    origin: randomUUID(), event: randomUUID(), reason: "released" as const, amount: n,
    actor: 1, grant: randomUUID(), shift: 1, counter: 1, digest: "a".repeat(64), at: new Date().toISOString(),
  }));
  const [a, b] = batch.map(({ origin, event, reason, amount }) =>
    ({ origin, event, reason, amount, refund: null, voidSale: null }));
  verifyReleaseReplies(batch, { results: [b, a] });
  for (const results of [
    [a], [a, a], [a, b, b], [a, { ...b, amount: 99 }], [a, { ...b, event: a!.event }],
    [a, { ...b, origin: randomUUID() }], [a, { ...b, refund: 1 }], [a, { ...b, voidSale: 1 }],
    [a, { ...b, reason: "damaged" }],
  ]) assert.throws(() => verifyReleaseReplies(batch, { results }));
});

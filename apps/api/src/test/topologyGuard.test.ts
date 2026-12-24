import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { requireFreePort, topologyUrl } from "./topologyGuard.js";

test("paired tests only select known databases on a dedicated local test endpoint", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const base = `postgres://postgres@${host}:5432/`;
    assert.equal(topologyUrl(base + "ezpos_test", "ezpos_stage_lan"), base + "ezpos_stage_lan");
  }
  for (const invalid of [
    "postgres://localhost:5432/shop",
    "postgres://localhost/ezpos_test",
    "postgres://example.invalid:5432/ezpos_test",
    "postgres://localhost:5432/ezpos_test?host=example.invalid",
    "https://localhost:5432/ezpos_test",
  ]) assert.throws(() => topologyUrl(invalid, "postgres"), /dedicated loopback/);
  assert.throws(() => topologyUrl("postgres://localhost:5432/ezpos_test", "shop"));
});

test("a busy lab port fails preflight and leaves its listener intact", async t => {
  const listener = createServer();
  t.after(() => listener.close());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  await assert.rejects(requireFreePort(address.port), /free lab port/);
  assert.equal(listener.listening, true);
  await requireFreePort(0);
});

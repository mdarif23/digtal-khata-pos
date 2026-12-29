import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import express from "express";
import { bridgeDownloads, posDistribution } from "../distribution.js";

test("source and installed servers resolve the right POS distribution", () => {
  const root = join(tmpdir(), "fixture");
  const source = join(root, "apps", "api");
  const installed = join(root, "installed", "service");
  assert.equal(posDistribution(source), join(root, "apps", "web-pos", "dist"));
  assert.equal(posDistribution(installed), join(root, "installed", "pos", "dist"));
  assert.equal(posDistribution(source, "../custom"), join(root, "apps", "custom"));
  assert.equal(posDistribution(installed, source), source);
});

test("source, compiled and installed APIs publish only the bridge ZIP", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ezpos-bridge-download-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const zip = "ezpos-bridge-win64.zip";
  function publish(dir: string, value: string) {
    const downloads = join(root, dir, "public", "downloads");
    mkdirSync(downloads, { recursive: true });
    writeFileSync(join(downloads, zip), value);
    writeFileSync(join(downloads, "other.zip"), "unpublished");
  }
  publish("api", "current");
  publish("api/dist", "stale");
  publish("installed/dist", "legacy");
  const app = express();
  const paths = { source: "api/src/app.ts", compiled: "api/dist/src/app.js", installed: "installed/dist/src/app.js", empty: "empty/dist/src/app.js" };
  for (const [name, file] of Object.entries(paths)) {
    app.use("/" + name, bridgeDownloads(pathToFileURL(join(root, file)).href));
  }
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  for (const name of ["source", "compiled", "installed"]) {
    const url = origin + "/" + name + "/";
    const response = await fetch(url + zip);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(await response.text(), name === "installed" ? "legacy" : "current");
    assert.equal((await fetch(url + zip, { method: "HEAD" })).status, 200);
    assert.equal((await fetch(url + zip, { method: "POST" })).status, 404);
    assert.equal((await fetch(url + "other.zip")).status, 404);
  }
  assert.equal((await fetch(origin + "/empty/" + zip)).status, 404);
  const previous = process.env.EZPOS_CUSTOMER_BRIDGE;
  try {
    for (const value of ["0","", "true"]) {
      process.env.EZPOS_CUSTOMER_BRIDGE = value;
      assert.equal((await fetch(origin + "/compiled/" + zip)).status, 404);
    }
    process.env.EZPOS_CUSTOMER_BRIDGE = "1";
    assert.equal((await fetch(origin + "/compiled/" + zip)).status, 200);
  } finally {
    if (previous === undefined) delete process.env.EZPOS_CUSTOMER_BRIDGE;
    else process.env.EZPOS_CUSTOMER_BRIDGE = previous;
  }
});

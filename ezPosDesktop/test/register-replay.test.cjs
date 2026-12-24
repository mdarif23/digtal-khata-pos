const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { buildSync } = require("esbuild");
const { Journal } = require("../build/journal.cjs");

// Bundle the actual main-process register, substituting only the Electron
// vault. The fake vault keeps synthetic values in memory across reopenings.
function registerFixture(dir) {
  const electron = join(dir, "electron.cjs");
  writeFileSync(electron, `
    const values = new Map();
    exports.safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString(value) {
        const id = String(values.size + 1);
        values.set(id, value);
        return Buffer.from(id);
      },
      decryptString: id => values.get(id.toString()),
    };
  `);
  const outfile = join(dir, "register.cjs");
  buildSync({
    entryPoints: [join(__dirname, "../src/main/register.ts")],
    alias: { electron },
    outfile, bundle: true, format: "cjs", platform: "node", target: "node24",
  });
  return require(outfile).Register;
}

test("a lookup cannot release a payment lock and restart replays only the frozen shift", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ezpos-register-"));
  let journal;
  t.after(() => {
    journal?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  writeFileSync(join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "test" } }));
  const Register = registerFixture(dir);
  function reopen() {
    journal?.close();
    journal = Journal.openProfile(dir);
    return new Register(dir, journal);
  }
  const origin = "https://counter.example.test";
  const target = { businessId: 2, locationId: 3, terminalId: 4 };
  const permissions = ["pos.create_sale"];
  const receipt = { saleId: 12, invoiceNumber: "TEST-12", finalTotal: 50, items: [] };
  const payload = {
    idempotencyKey: "sale-0012", items: [{ variantId: 8, quantity: 1 }],
    payments: [{ method: "cash", amount: 50 }],
  };
  const frozen = {
    kind: "sale", version: 1, destination: "ezpos://register/api",
    scope: "cart:1:2:t4:checkout:3", payload,
  };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let installation, attempts = 0, shift = 41;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { pathname, origin: destination } = new URL(url);
    assert.equal(destination, origin);
    assert.equal(options.redirect, "error");
    const data = value => Response.json({ data: value });
    if (pathname === "/api/store/profile") return Response.json({ windowsPilot: true });
    if (pathname === "/api/auth/device/login" || pathname === "/api/auth/device/refresh") {
      const body = JSON.parse(options.body);
      if (pathname.endsWith("/login")) installation = body.installationId;
      assert.ok(installation);
      assert.equal(body.installationId, installation);
      const now = Date.now();
      return data({
        sessionId: 10, accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
        snapshot: {
          ...target, installationId: installation, platform: "windows", userId: 1,
          destination: "cloud", issuedAt: now, expiresAt: now + 60000, accessMode: "full",
          canSell: false, permissions,
        },
      });
    }
    const headers = new Headers(options.headers);
    assert.equal(headers.get("X-Terminal-Id"), "4");
    if (pathname === "/api/auth/device/register") return data({
      user: { id: 1 }, location: { id: 3 }, terminalId: 4, accessMode: "full",
      businesses: [{ businessId: 2, permissions }],
    });
    if (pathname === "/api/sessions/current") return data({ id: shift, status: "open", ...target });
    if (pathname === "/api/sales/quote") return data({ total: 50 });
    assert.equal(pathname, "/api/sales");
    assert.equal(headers.get("X-Register-Session-Id"), "41");
    assert.deepEqual(JSON.parse(options.body), payload);
    if (++attempts === 1) {
      started.resolve();
      await release.promise;
      throw Error("lost sale reply");
    }
    return Response.json({ data: { sale: { id: 12, invoiceNumber: "TEST-12" }, receipt } }, { status: 201 });
  });

  let register = reopen();
  const post = (path, body = {}) => {
    const url = new URL("ezpos://register/api/" + path);
    return register.api(new Request(url, { method: "POST", body: JSON.stringify(body) }), url);
  };
  assert.equal((await post("sales", payload)).status, 401);
  await register.unlock({ ...target, origin, email: "test@example.test", password: "test", reconciled: true });
  assert.equal((await post("admin/users")).status, 404);
  const scope = register.scope;
  await register.freeze(frozen, payload.items);
  const first = post("sales", payload);
  await Promise.race([started.promise, first.then(() => assert.fail("sale was not sent"))]);
  try {
    assert.equal((await post("sales/quote")).status, 200);
    assert.equal((await post("sales", payload)).status, 425);
    assert.equal((await post("sessions/41/close")).status, 409);
    await assert.rejects(register.lock());
  } finally {
    release.resolve();
    await assert.rejects(first, /lost sale reply/);
  }
  shift = 42;
  register = reopen();
  await register.unlock();
  assert.equal(register.scope, scope);
  assert.deepEqual(journal.pending(scope), frozen);
  await assert.rejects(post("sales", { ...payload, idempotencyKey: "changed-key" }));
  assert.equal((await post("sales", payload)).status, 201);
  assert.equal(attempts, 2);
  assert.equal(journal.pending(scope), null);
  assert.deepEqual(journal.saved(scope, 12), receipt);
  assert.equal(journal.summary().confirmed, 1);
});

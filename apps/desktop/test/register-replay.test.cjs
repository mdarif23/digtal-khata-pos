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

test("a customer register can pair different shops without allowing a server switch", async t => {
  const root = mkdtempSync(join(tmpdir(), "ezpos-customer-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const Register = registerFixture(root);
  const service = "https://api.shop.test";
  const observed = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, service);
    assert.equal(options.redirect, "error");
    observed.push(pathname);
    if (pathname === "/api/store/profile") return Response.json({ windowsPilot: true });
    const data = value => Response.json({ data: value });
    const permissions = ["pos.create_sale"];
    if (pathname === "/api/auth/device/login") {
      const { businessId, locationId, terminalId, installationId } = JSON.parse(options.body);
      const issuedAt = Date.now();
      return data({
        sessionId: businessId, accessToken: "test-access", refreshToken: "test-refresh",
        snapshot: { businessId, locationId, terminalId, installationId, platform: "windows",
          userId: businessId, destination: "cloud", issuedAt, expiresAt: issuedAt + 60000,
          accessMode: "full", canSell: false, permissions },
      });
    }
    assert.equal(pathname, "/api/auth/device/register");
    const headers = new Headers(options.headers);
    const businessId = Number(headers.get("X-Business-Id"));
    return data({ user: { id: businessId }, location: { id: businessId + 1 }, terminalId: businessId + 2,
      accessMode: "full", businesses: [{ businessId, permissions }] });
  });
  for (const businessId of [10, 20]) {
    const folder = mkdtempSync(join(root, "profile-"));
    writeFileSync(join(folder, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "test" } }));
    const db = Journal.openProfile(folder);
    try {
      const register = new Register(folder, db, undefined, service);
      assert.equal(register.info().customerOrigin, service);
      const input = { businessId, locationId: businessId + 1, terminalId: businessId + 2,
        email: "owner@example.test", password: "test", code: "0123456789abcdef0123", reconciled: true };
      const before = observed.length;
      for (const origin of ["https://different.test", "http://127.0.0.1:58609"])
        await assert.rejects(register.unlock({ ...input, origin }), /original service/);
      assert.equal(observed.length, before);
      await register.unlock({ ...input, origin: service });
      assert.equal(register.terminal, businessId + 2);
      assert.equal(register.info().target.businessId, businessId);
      assert.throws(() => new Register(folder, db, undefined, "https://different.test"), /original service/);
      assert.equal(observed.length, before + 3);
    } finally { db.close(); }
  }
});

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

// Real SQLite journal with a disposable vault and an in-memory shop transport.
for (const scenario of ["expired shift", "expired upload", "expired reserve", "denied", "still expired",
  "changed cashier", "network loss", "access revoked", "expired checkout", "denied upload"]) {
  test("Windows offline cash recovery: " + scenario, async t => {
    const dir = mkdtempSync(join(tmpdir(), "ezpos-offline-"));
    const journal = Journal.openProfile(dir);
    t.after(() => {
      journal.close();
      rmSync(dir, { recursive:true, force:true, maxRetries:3 });
    });
    writeFileSync(join(dir, "Local State"), JSON.stringify({os_crypt:{encrypted_key:"test"}}));
    const Register = registerFixture(dir);
    const register = new Register(dir, journal);
    const target = {businessId:2, locationId:3, terminalId:4};
    const origin = "https://counter.example.test";
    const permissions = ["pos.create_sale", "cash_register.view", "products.view"];
    const data = value => Response.json({ data:value });
    let rotations = 0, shifts = 0, installation;
    const reserves = [], uploads = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const { pathname, origin: destination } = new URL(url);
      assert.equal(destination, origin);
      const body = options.body && JSON.parse(options.body);
      const now = Date.now();
      if (pathname === "/api/store/profile") return Response.json({windowsPilot:true});
      if (pathname === "/api/auth/device/login" || pathname === "/api/auth/device/refresh") {
        if (pathname.endsWith("/login")) installation = body.installationId;
        else rotations++;
        assert.equal(body.installationId, installation);
        return data({sessionId:1, accessToken:"access-" + rotations, refreshToken:"refresh-" + rotations,
          snapshot:{...target, installationId:installation, platform:"windows", userId:1, destination:"cloud",
            issuedAt:now, expiresAt:now+60000, canSell:false, accessMode:"full", permissions}});
      }
      assert.equal(options.headers.Authorization, "Bearer access-" + rotations);
      if (pathname === "/api/auth/device/register") return data({
        user:{id:rotations && scenario === "changed cashier" ? 9 : 1}, location:{id:3}, terminalId:4,
        accessMode:"full", businesses:[{businessId:2,permissions}], offlineCash:!(rotations && scenario === "access revoked"),
      });
      if (pathname === "/api/sessions/current") {
        shifts++;
        if (scenario === "denied") return new Response(null,{status:403});
        if (scenario === "still expired" || (["expired shift","changed cashier","access revoked","expired checkout"].includes(scenario) && !rotations))
          return new Response(null,{status:401});
        return data({...target,id:41,status:"open"});
      }
      if (pathname === "/api/auth/device/windows/reserve") {
        reserves.push(options.body);
        if (scenario === "expired reserve" && !rotations) return new Response(null,{status:401});
        return data({...body, scope:JSON.stringify(["cloud",2,3,4,1,installation]), issued:now, verified:now,
          expires:now+60000, poisha:10000, names:["Demo Tea"], subtotal:10000, savings:0, vat:0, offers:[],
          prices:"[[8,1,100]]", priceRef:"lab-price"});
      }
      if (pathname === "/api/auth/device/windows/upload") {
        uploads.push(options.body);
        if (scenario === "network loss") throw Error("lost response");
        if (scenario === "denied upload") return new Response(null,{status:403});
        if (scenario === "expired upload" && !rotations) return new Response(null,{status:401});
        return data({...body, invoice:"LAB-20", saleId:20, change:0});
      }
      if (pathname === "/api/auth/device/windows/resolve") return data({...body,state:"confirmed"});
      assert.fail("unexpected dispatch " + pathname);
    });
    await register.unlock({...target, origin, email:"test@example.test", password:"test", reconciled:true});
    if (scenario === "expired checkout") {
      const items = [{variantId:8,quantity:1}];
      const record = {kind:"sale",version:1,destination:"ezpos://register/api",scope:"cart:1:2:t4:checkout:3",
        payload:{idempotencyKey:"sale-0041",items,payments:[{method:"cash", amount:100}]}};
      await register.freeze(record,items);
      assert.deepEqual(journal.pending(register.scope),record);
      assert.equal(journal.read(register.scope,"shift"),41);
      assert.equal(rotations,1);
      assert.equal(shifts,2);
      return;
    }
    const reserve = () => register.offline({action:"reserve",items:[{variantId:8,quantity:1}]});
    if (["denied","still expired","changed cashier","access revoked"].includes(scenario)) {
      await assert.rejects(reserve());
      assert.equal(rotations, scenario === "denied" ? 0 : 1);
      assert.equal(shifts, scenario === "still expired" ? 2 : 1);
      assert.equal(reserves.length,0);
      assert.equal(journal.summary().pending,0);
      return;
    }
    const [slot] = await reserve();
    assert.equal(slot.state,"ready");
    assert.equal(reserves.length,scenario === "expired reserve" ? 2 : 1);
    assert.equal(new Set(reserves).size,1);
    await register.offline({action:"sell",key:slot.key,cash:10000});
    const sync = () => register.offline({action:"sync"});
    if (scenario === "network loss" || scenario === "denied upload") {
      await assert.rejects(sync());
      assert.equal(uploads.length,1);
      assert.equal(rotations,0);
      assert.equal((await register.offline({action:"list"}))[0].state,"pending");
      return;
    }
    await sync();
    const [saved] = await sync();
    assert.equal(saved.state,"confirmed");
    assert.equal(saved.receipt.invoice,"LAB-20");
    assert.equal(rotations,1);
    assert.equal(uploads.length,scenario === "expired upload" ? 2 : 1);
    assert.equal(new Set(uploads).size,1);
    assert.equal(journal.summary().pending,0);
  });
}

/**
 * POS terminal & hardware bridge integration tests (Phase 5 backend).
 *
 * Covers the pairing flow (one-time code → terminal secret), terminal
 * administration, terminal-secret authentication, targeted drawer-open
 * commands (permissions, sale/location binding, claim + ack state
 * machine, expiry), and business isolation.
 *
 * Double-guarded like the other suites: runs ONLY with INTEGRATION_TESTS=1
 * AND DATABASE_URL pointing at ezpos_test (fail-closed). Plain `npm test`
 * NEVER runs this file.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { buildApp } from "../app.js";
import { ensureRbacSeed } from "../rbac/seed.js";

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

describe("pos terminals integration", { skip: !runIntegration }, () => {
  let server: import("node:http").Server | undefined;
  let baseUrl = "";

  before(async () => {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const db = await client.query("SELECT current_database() AS db");
    if (db.rows[0]?.db !== "ezpos_test") {
      await client.end();
      throw new Error(
        `SAFETY ABORT: connected to "${db.rows[0]?.db}" — integration tests may only run against ezpos_test.`,
      );
    }
    await client.query(
      `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active)
       VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true)
       ON CONFLICT (slug) DO UPDATE
       SET limits = NULL,
           features = '{"multiLocation":true,"advancedReports":true,"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"multipleOnlineStores":true,"advancedWebhooks":true}'::jsonb,
           is_active = true`,
    );
    await client.end();
    await ensureRbacSeed();
    const app = buildApp();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(() => {
    server?.close();
  });

  const stamp = Date.now();
  interface Ctx {
    token: string;
    businessId: number;
    userId: number;
  }

  interface Bridge {
    terminalId: number;
    secret: string;
  }

  async function api(
    ctx: Ctx,
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.token}`,
        "X-Business-Id": String(ctx.businessId),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  function payload<T>(res: { body: unknown }): T {
    return res.body as T;
  }

  async function registerOwner(
    businessName: string,
  ): Promise<{ ctx: Ctx; locationId: number }> {
    const email = `term-${stamp}-${Math.floor(Math.random() * 1e6)}@example.test`;
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Terminal Owner",
        email,
        password: "strong-password-123",
      }),
    });
    assert.equal(reg.status, 201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    const loginBody = (await login.json()) as {
      accessToken: string;
      user: { id: number };
    };
    const ctx: Ctx = {
      token: loginBody.accessToken,
      businessId: 0,
      userId: loginBody.user.id,
    };
    const biz = await api(ctx, "POST", "/api/businesses", { name: businessName });
    assert.equal(biz.status, 201);
    ctx.businessId = payload<{ business: { id: number } }>(biz).business.id;
    const loc = await api(ctx, "POST", "/api/locations", { name: "Main" });
    assert.equal(loc.status, 201);
    return { ctx, locationId: payload<{ data: { id: number } }>(loc).data.id };
  }

  /** Pairs a bridge terminal for the given owner/location. */
  async function pairBridge(
    ctx: Ctx,
    deviceName: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<Bridge> {
    const codeRes = await api(ctx, "POST", "/api/terminals/pairing-code", undefined, extraHeaders);
    assert.equal(codeRes.status, 201, JSON.stringify(codeRes.body));
    const code = payload<{ data: { code: string } }>(codeRes).data.code;
    assert.match(code, /^[A-Z2-9]{8}$/);
    const pair = await fetch(`${baseUrl}/api/bridge/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName, deviceInfo: { os: "Windows", version: "1.0.0" } }),
    });
    const pairText = await pair.text();
    assert.equal(pair.status, 201, pairText);
    const body = JSON.parse(pairText) as {
      data: { terminalId: number; secret: string; terminalName: string };
    };
    assert.match(body.data.secret, /^ezpos_tb_[0-9a-f]{48}$/);
    return { terminalId: body.data.terminalId, secret: body.data.secret };
  }

  function bridgeHeaders(bridge: Bridge): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bridge.secret}`,
      "X-Terminal-Id": String(bridge.terminalId),
    };
  }

  async function bridgeCall(
    bridge: Bridge,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: bridgeHeaders(bridge),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  let owner: Ctx;
  let other: Ctx;
  let bridge: Bridge;
  let otherBridge: Bridge;
  let cashier: Ctx;
  let variantId = 0;

  before(async () => {
    const main = await registerOwner(`Term Biz ${stamp}`);
    owner = main.ctx;
    const second = await registerOwner(`Term Biz B ${stamp}`);
    other = second.ctx;

    // A stocked product so the cashier can make a sale.
    const unitRes = await api(owner, "POST", "/api/product/unit", {
      unitName: `Piece ${stamp}`,
      abbreviation: "Pcs",
    });
    const unitId = payload<{ data: { value: number } }>(unitRes).data.value;
    await api(owner, "POST", "/api/product", {
      name: `Term Cola ${stamp}`,
      categoryId: null,
      brandId: null,
      unitId,
      description: "",
      productType: "physical",
      hasVariants: false,
      trackingType: "none",
      supplierId: null,
      status: "active",
      imageUrl: null,
      imageFile: null,
      source: "opening",
      variants: [
        {
          sku: `TERM-${stamp}`,
          barcode: null,
          sellingPrice: 100,
          alertQuantity: 5,
          isDefault: true,
          status: "active",
          imageUrl: null,
          imageFile: null,
          batchNumber: `TB-${stamp}`,
          purchasePrice: 40,
          quantity: 100,
          expiryDate: null,
        },
      ],
    });
    const list = await api(owner, "GET", "/api/products");
    const created = (
      list.body as { name: string; variants: { id: number }[] }[]
    ).find((p) => p.name === `Term Cola ${stamp}`);
    assert.ok(created);
    variantId = created.variants[0]!.id;

    bridge = await pairBridge(owner, `Front Counter ${stamp}`);
    otherBridge = await pairBridge(other, `Back Office ${stamp}`);
  });

  it("pairs a bridge through a one-time code; codes are single-use", async () => {
    const terminals = await api(owner, "GET", "/api/terminals");
    assert.equal(terminals.status, 200);
    const rows = payload<{ data: { id: number; paired: boolean; name: string }[] }>(
      terminals,
    ).data;
    const mine = rows.find((t) => t.id === bridge.terminalId);
    assert.ok(mine);
    assert.equal(mine.paired, true);
    assert.equal(mine.name, `Front Counter ${stamp}`);

    // The code from setup is used: pairing again with the same code fails.
    const codeRes = await api(owner, "POST", "/api/terminals/pairing-code");
    const code = payload<{ data: { code: string } }>(codeRes).data.code;
    const preview = () => fetch(`${baseUrl}/api/bridge/preview`, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({code}),
    });
    const destination = await preview();
    assert.equal(destination.status,200);
    assert.equal((await destination.json() as {data:{businessId:number}}).data.businessId,owner.businessId);
    const first = await fetch(`${baseUrl}/api/bridge/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Ghost" }),
    });
    assert.equal(first.status, 201);
    assert.equal((await preview()).status,409);
    const replay = await fetch(`${baseUrl}/api/bridge/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Ghost 2" }),
    });
    assert.equal(replay.status, 409);

    // Made-up codes fail cleanly.
    const bogus = await fetch(`${baseUrl}/api/bridge/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "ZZZZZZZZ" }),
    });
    assert.equal(bogus.status, 400);
  });

  it("creates a hardware-less terminal directly (POST /api/terminals)", async () => {
    const created = await api(owner, "POST", "/api/terminals", {
      name: `Counter PC ${stamp}`,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const terminal = payload<{
      data: { id: number; name: string; paired: boolean; status: string };
    }>(created).data;
    assert.equal(terminal.paired, false);
    assert.equal(terminal.status, "active");
    assert.equal(terminal.name, `Counter PC ${stamp}`);

    // Duplicate name at the same location is suffixed, not rejected.
    const again = await api(owner, "POST", "/api/terminals", {
      name: `Counter PC ${stamp}`,
    });
    assert.equal(again.status, 201);
    assert.equal(
      payload<{ data: { name: string } }>(again).data.name,
      `Counter PC ${stamp} (2)`,
    );

    // Blank names refused.
    const blank = await api(owner, "POST", "/api/terminals", { name: "   " });
    assert.equal(blank.status, 400);
  });

  it("a per-terminal pairing code attaches the bridge to the existing terminal", async () => {
    const created = await api(owner, "POST", "/api/terminals", {
      name: `Drawer PC ${stamp}`,
    });
    assert.equal(created.status, 201);
    const terminalId = payload<{ data: { id: number } }>(created).data.id;

    const codeRes = await api(
      owner,
      "POST",
      `/api/terminals/${terminalId}/pairing-code`,
    );
    assert.equal(codeRes.status, 201);
    const issued = payload<{ data: { code: string; terminalId: number } }>(
      codeRes,
    ).data;
    assert.equal(issued.terminalId, terminalId);

    // Another business minting for the same id cannot reach across.
    const foreign = await api(
      other,
      "POST",
      `/api/terminals/${terminalId}/pairing-code`,
    );
    assert.equal(foreign.status, 404);

    // The bridge redeems the code: ATTACH to the existing terminal —
    // same id, same name, no new row.
    const pair = await fetch(`${baseUrl}/api/bridge/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: issued.code,
        deviceName: "ignored-on-attach",
        deviceInfo: { os: "Windows" },
      }),
    });
    assert.equal(pair.status, 201);
    const pairedBody = JSON.parse(await pair.text()) as {
      data: { terminalId: number; terminalName: string; secret: string };
    };
    assert.equal(pairedBody.data.terminalId, terminalId);
    assert.equal(pairedBody.data.terminalName, `Drawer PC ${stamp}`);

    // The attached secret authenticates as that terminal.
    const self = await fetch(`${baseUrl}/api/bridge/terminal`, {
      headers: bridgeHeaders({
        terminalId,
        secret: pairedBody.data.secret,
      }),
    });
    assert.equal(self.status, 200);

    const list = await api(owner, "GET", "/api/terminals");
    const mine = payload<{ data: { id: number; paired: boolean }[] }>(
      list,
    ).data.find((t) => t.id === terminalId);
    assert.ok(mine);
    assert.equal(mine.paired, true);
  });

  it("terminal authentication is required and secrets are validated", async () => {
    const noAuth = await fetch(`${baseUrl}/api/bridge/terminal`);
    assert.equal(noAuth.status, 401);

    const badSecret = await fetch(`${baseUrl}/api/bridge/terminal`, {
      headers: bridgeHeaders({ terminalId: bridge.terminalId, secret: "ezpos_tb_deadbeef" }),
    });
    assert.equal(badSecret.status, 401);

    // A valid secret presented for ANOTHER terminal's id fails.
    const swapped = await fetch(`${baseUrl}/api/bridge/terminal`, {
      headers: bridgeHeaders({ terminalId: otherBridge.terminalId, secret: bridge.secret }),
    });
    assert.equal(swapped.status, 401);

    const self = await bridgeCall(bridge, "GET", "/api/bridge/terminal");
    assert.equal(self.status, 200);
    assert.equal(payload<{ data: { terminalId: number } }>(self).data.terminalId, bridge.terminalId);
  });

  it("staff without pos_terminal.manage cannot mint pairing codes", async () => {
    const roles = await api(owner, "GET", "/api/roles");
    const cashierRole = payload<{ data: { id: number; slug: string }[] }>(roles).data.find(
      (r) => r.slug === "cashier",
    );
    assert.ok(cashierRole);
    const email = `term-cashier-${stamp}@example.test`;
    const locationList = payload<{ data: { id: number; isDefault: boolean }[] }>(
      await api(owner, "GET", "/api/locations"),
    ).data;
    const defaultLocationId =
      locationList.find((l) => l.isDefault)?.id ?? locationList[0]!.id;
    const created = await api(owner, "POST", "/api/users", {
      fullName: "Term Cashier",
      email,
      password: "strong-password-123",
      roleIds: [cashierRole.id],
      locationIds: [defaultLocationId],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    cashier = {
      token: ((await login.json()) as { accessToken: string }).accessToken,
      businessId: owner.businessId,
      userId: payload<{ data: { userId: number } }>(created).data.userId,
    };

    const denied = await api(cashier, "POST", "/api/terminals/pairing-code");
    assert.equal(denied.status, 403);

    // Drawer operators may still LIST terminals (the POS needs the list to
    // target the right drawer) — cash_drawer.open covers it.
    const list = await api(cashier, "GET", "/api/terminals");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(
      payload<{ data: { id: number }[] }>(list).data.some(
        (t) => t.id === bridge.terminalId,
      ),
    );
    // …but command history remains a pos_terminal.view capability.
    const history = await api(cashier, "GET", `/api/terminals/${bridge.terminalId}/commands`);
    assert.equal(history.status, 403);
  });

  it("a restricted manager cannot operate a terminal in another branch", async () => {
    const manager = (await api(owner, "GET", "/api/roles")).body.data.find((r: any) => r.slug === "manager");
    const home = (await api(owner, "GET", "/api/locations")).body.data.find((l: any) => l.isDefault).id;
    const branch = (await api(owner, "POST", "/api/locations", { name: "Restricted branch" })).body.data.id;
    const headers = { "X-Location-Id": String(branch) };
    const target = await pairBridge(owner, "Restricted counter", headers);
    const command = await api(owner, "POST", "/api/hardware/commands", {
      terminalId: target.terminalId, type: "drawer_open",reason:"Branch test",
    }, headers);
    assert.equal(command.status, 201);
    const credentials = { email: `restricted-${stamp}@example.test`, password: "strong-password-123" };
    const created = await api(owner, "POST", "/api/users", {
      fullName: "Restricted Manager", ...credentials, roleIds: [manager.id], locationIds: [home],
    });
    assert.equal(created.status, 201);
    const login = await api(owner, "POST", "/api/auth/login", credentials);
    const staff = { token: login.body.accessToken, businessId: owner.businessId, userId: created.body.data.userId };
    const path = "/api/terminals/" + target.terminalId;
    const own = "/api/terminals/" + bridge.terminalId;
    assert.equal((await api(staff, "GET", own)).status, 200);
    for (const [method, url, body] of [
      ["GET", path], ["GET", path + "/commands"], ["GET", "/api/hardware/commands/" + command.body.data.id],
      ["POST", path + "/rotate-secret"], ["PATCH", path, { locationId: home }],
      ["PATCH", own, { locationId: branch }], ["DELETE", path],
    ] as const) {
      const response = await api(staff, method, url, body);
      assert.equal(response.status, 403, method + " " + url);
    }
    assert.equal((await api(owner, "GET", path)).status, 200);
    assert.equal((await bridgeCall(target, "GET", "/api/bridge/terminal")).status, 200);
  });

  it("businesses cannot see or target each other's terminals", async () => {
    const foreign = await api(other, "GET", `/api/terminals/${bridge.terminalId}`);
    assert.equal(foreign.status, 404);
    const foreignCommands = await api(
      other,
      "GET",
      `/api/terminals/${bridge.terminalId}/commands`,
    );
    assert.equal(foreignCommands.status, 404);
    const foreignCommandPost = await api(other, "POST", "/api/hardware/commands", {
      terminalId: bridge.terminalId,
      type: "drawer_open",
    });
    assert.equal(foreignCommandPost.status, 404);
  });

  it("routes one bounded label to the bound bridge and keeps its pixels out of history", async () => {
    const headers = { "X-Terminal-Id": String(bridge.terminalId) };
    const job = {
      terminalId: bridge.terminalId, type: "print_label", requestId: crypto.randomUUID(),
      bitmap: Buffer.alloc(49 * 296, 4).toString("base64"), copies: 1,
    };
    const print = (body: unknown) => api(owner, "POST", "/api/hardware/print", body, headers);
    assert.equal((await api(owner, "POST", "/api/hardware/print", job)).status, 400);
    assert.equal((await print({ ...job, terminalId: job.terminalId + 1 })).status, 400);
    assert.equal((await print({ ...job, printerName: "other" })).status, 400);
    assert.equal((await print({ ...job, bitmap: "AAAA" })).status, 400);
    assert.equal((await print({ ...job, copies: 51 })).status, 400);
    const [first, again] = await Promise.all([print(job), print(job)]);
    assert.equal(first.status, 201);
    assert.equal(first.body.data.id, again.body.data.id);
    assert.equal((await print({ ...job, copies: 2 })).status, 409);
    const id = first.body.data.id;
    const claim = () => bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
    const received = payload<{ data: { id: number; print: { bitmap: string } }[] }>(await claim()).data;
    assert.equal(received.length, 1);
    assert.equal(received[0]?.id, id);
    assert.equal(received[0]?.print.bitmap, job.bitmap);
    assert.deepEqual((await claim()).body.data, []);
    for (const status of ["validated", "executing", "completed"]) {
      const response = await bridgeCall(bridge, "POST", "/api/bridge/commands/" + id + "/ack", { status });
      assert.equal(response.status, 200);
    }
    const status = await api(owner, "GET", "/api/hardware/print/" + id, undefined, headers);
    assert.equal(status.body.data.status, "completed");
    assert.equal(status.body.data.print, undefined);
    assert.equal(JSON.stringify(status.body).includes(job.bitmap), false);
  });

  it("clears expired print data and never reissues a claimed job after a lost response", async () => {
    const headers = { "X-Terminal-Id": String(bridge.terminalId) };
    const submit = (requestId: string) => api(owner, "POST", "/api/hardware/print", {
      terminalId: bridge.terminalId, type: "print_label", requestId,
      bitmap: Buffer.alloc(49 * 296, 3).toString("base64"), copies: 1,
    }, headers);
    const claim = () => bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
    const claimedKey = crypto.randomUUID();
    const expiredKey = crypto.randomUUID();
    const claimed = (await submit(claimedKey)).body.data.id;
    const claims = await Promise.all([claim(), claim()]);
    assert.deepEqual(claims.flatMap(r => r.body.data.map((job: { id: number }) => job.id)), [claimed]);
    const ack = (status: string) => bridgeCall(bridge, "POST", "/api/bridge/commands/" + claimed + "/ack", { status });
    assert.equal((await ack("validated")).status, 200);
    assert.equal((await ack("executing")).status, 200);
    const pending = (await submit(expiredKey)).body.data.id;
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      const cleared = async () => (await client.query(
        "SELECT bitmap IS NULL AS cleared FROM hardware_print_jobs WHERE command_id IN ($1,$2) ORDER BY command_id",
        [claimed, pending],
      )).rows.map(row => row.cleared);
      assert.deepEqual(await cleared(), [true, false]);
      await client.query("UPDATE hardware_commands SET expires_at = now() - interval '1 second' WHERE id IN ($1,$2)",
        [claimed, pending]);
      // The bridge can still be offline when the cashier repeats a lost POST.
      assert.equal((await submit(expiredKey)).body.data.status, "expired");
      assert.deepEqual(await cleared(), [true, true]);
    } finally {
      await client.end();
    }
    for (const [key, id, status] of [[claimedKey, claimed, "unknown_outcome"], [expiredKey, pending, "expired"]] as const) {
      const retry = await submit(key);
      assert.equal(retry.body.data.id, id);
      assert.equal(retry.body.data.status, status);
    }
    assert.equal((await ack("executing")).status, 409);
    assert.equal((await ack("completed")).status, 200);
    assert.equal((await ack("completed")).status, 200);
    assert.equal((await ack("failed")).status, 409);
    assert.deepEqual((await claim()).body.data, []);
  });

  it("runs the drawer command lifecycle: create → claim → execute → complete", async () => {
    // Owner (wildcard) may open the drawer without a sale.
    const created = await api(owner, "POST", "/api/hardware/commands", {
      terminalId: bridge.terminalId,
      type: "drawer_open",
      reason: "cash drawer check",
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const commandId = payload<{ data: { id: number; status: string } }>(created).data.id;
    assert.equal(payload<{ data: { status: string } }>(created).data.status, "pending");

    // The bridge claims it — exactly once.
    const claimed = await bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
    assert.equal(claimed.status, 200);
    const claimedRows = payload<{ data: { id: number; status: string }[] }>(claimed).data;
    const mine = claimedRows.find((c) => c.id === commandId);
    assert.ok(mine, "the pending command was delivered to its own terminal");
    assert.equal(mine.status, "received");
    const reClaim = await bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
    assert.equal(
      payload<{ data: unknown[] }>(reClaim).data.length,
      0,
      "a claimed command is never delivered twice",
    );

    // Terminal acks: pending commands cannot be acked directly; progress is
    // one-way until completion.
    const pendingAck = await bridgeCall(bridge, "POST", "/api/bridge/commands/0/ack", {
      status: "executing",
    });
    assert.equal(pendingAck.status, 400);

    const advance=(status:string)=>bridgeCall(bridge,"POST","/api/bridge/commands/"+commandId+"/ack",{status});
    assert.equal((await advance("executing")).status,409);
    assert.equal((await advance("validated")).status,200);
    const exec = await bridgeCall(bridge, "POST", `/api/bridge/commands/${commandId}/ack`, {
      status: "executing",
    });
    assert.equal(exec.status, 200, JSON.stringify(exec.body));
    const done = await bridgeCall(bridge, "POST", `/api/bridge/commands/${commandId}/ack`, {
      status: "completed",
      detail: { via: "ESC/POS pin 2", printer: "TM-T20III" },
    });
    assert.equal(done.status, 200);

    // POS-side status polling sees the outcome.
    const status = await api(owner, "GET", `/api/hardware/commands/${commandId}`);
    assert.equal(status.status, 200);
    const statusBody = payload<{ data: { status: string; result: unknown } }>(status).data;
    assert.equal(statusBody.status, "completed");
    assert.deepEqual(statusBody.result, { via: "ESC/POS pin 2", printer: "TM-T20III" });

    const observed={commandId,opened:false};
    assert.equal((await api(other,"POST","/api/hardware/commands/observe",observed)).status,409);
    assert.equal((await api(owner,"POST","/api/hardware/commands/observe",observed)).status,200);
    assert.equal((await api(owner,"POST","/api/hardware/commands/observe",{commandId,opened:true})).status,409);

    // Terminal states are immutable — no re-execution of a settled command.
    const replay = await bridgeCall(bridge, "POST", `/api/bridge/commands/${commandId}/ack`, {
      status: "executing",
    });
    assert.equal(replay.status, 409);

    // History is queryable per terminal.
    const history = await api(owner, "GET", `/api/terminals/${bridge.terminalId}/commands`);
    assert.equal(history.status, 200);
    assert.ok(
      payload<{ data: { id: number }[] }>(history).data.some((c) => c.id === commandId),
    );
  });

  it("drawer command permissions: cashier may kick after a sale, not without one", async () => {
    // No-sale kick: cashier lacks cash_drawer.open_without_sale.
    const denied = await api(cashier, "POST", "/api/hardware/commands", {
      terminalId: bridge.terminalId,
      type: "drawer_open",
    });
    assert.equal(denied.status, 403);

    const headers={"X-Terminal-Id":String(bridge.terminalId)};
    const register=await api(owner,"POST","/api/registers",{name:"Drawer test register"});
    assert.equal(register.status,201,JSON.stringify(register.body));
    const shift=await api(cashier,"POST","/api/registers/"+register.body.data.id+"/open",{openingCash:20},headers);
    assert.equal(shift.status,201,JSON.stringify(shift.body));
    const sale = await api(cashier, "POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: 100, tendered: 100 }],
      discount: null,
      vatPercent: 0,
      items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    },headers);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const saleId = (sale.body as { data: { sale: { id: number } } }).data.sale.id;
    const receipt = {
      terminalId: bridge.terminalId, type: "print_receipt", automatic: true, saleId,
      bitmap: Buffer.alloc(72 * 40, 3).toString("base64"),
    };
    const autoPrint = () => api(owner, "POST", "/api/hardware/print",
      { ...receipt, requestId: crypto.randomUUID() }, headers);
    const [original, replay] = await Promise.all([autoPrint(), autoPrint()]);
    assert.equal(original.status, 201, JSON.stringify(original.body));
    assert.equal(original.body.data.id, replay.body.data.id);
    const printClaim = await bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
    assert.equal(printClaim.body.data.length, 1);
    assert.equal(printClaim.body.data[0].type, "print_receipt");
    for (const status of ["validated", "executing", "completed"]) {
      assert.equal((await bridgeCall(bridge, "POST",
        "/api/bridge/commands/" + original.body.data.id + "/ack", { status })).status, 200);
    }
    const noncash = await api(cashier,"POST","/api/sales",{
      saleDate:new Date().toISOString(),customerId:null,discount:null,vatPercent:0,
      payments:[{method:"card",amount:100,reference:"test-counter-slip"}],
      items:[{variantId,quantity:1,unitPrice:100,discount:null}],
    },headers);
    assert.equal(noncash.status,201,JSON.stringify(noncash.body));
    const rejected=await api(cashier,"POST","/api/hardware/commands",{
      terminalId:bridge.terminalId,type:"drawer_open",saleId:noncash.body.data.sale.id,requestId:crypto.randomUUID(),
    },headers);
    assert.equal(rejected.status,400);
    const input={terminalId:bridge.terminalId,type:"drawer_open",saleId,requestId:crypto.randomUUID()};
    const missing=await api(cashier,"POST","/api/hardware/commands",input);
    assert.equal(missing.status,400);
    const tabs=[input,{...input,requestId:crypto.randomUUID()}];
    const results=await Promise.all(tabs.map(tab=>api(cashier,"POST","/api/hardware/commands",tab,headers)));
    assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
    const winner=results.findIndex(r=>r.status===201);
    const allowed=results[winner]!;
    input.requestId=tabs[winner]!.requestId;
    const requestId=input.requestId;
    assert.equal(allowed.status,201,JSON.stringify(allowed.body));
    const repeat=await api(cashier,"POST","/api/hardware/commands",input,headers);
    assert.equal(repeat.body.data.id,allowed.body.data.id);
    const found=await api(cashier,"GET","/api/hardware/commands/request/"+requestId,undefined,headers);
    assert.equal(found.body.data.id,allowed.body.data.id);
    const duplicate = await api(cashier, "POST", "/api/hardware/commands", {
      terminalId: bridge.terminalId, type: "drawer_open", saleId,
    },headers);
    assert.equal(duplicate.status, 409);

    // The terminal must sit at the sale's own location — a foreign-location
    // terminal is unreachable (404-masked, same as a missing terminal).
    const secondLoc = await api(owner, "POST", "/api/locations", { name: `Branch ${stamp}` });
    const secondLocId = payload<{ data: { id: number } }>(secondLoc).data.id;
    const branchBridge = await pairBridge(
      owner,
      `Branch Terminal ${stamp}`,
      { "X-Location-Id": String(secondLocId) },
    );
    const wrongLocation = await api(cashier, "POST", "/api/hardware/commands", {
      terminalId: branchBridge.terminalId,
      type: "drawer_open",
      saleId,
    });
    assert.equal(wrongLocation.status, 404);

    // Deactivating the branch terminal blocks commands outright.
    const deactivated = await api(owner, "PATCH", `/api/terminals/${branchBridge.terminalId}`, {
      status: "inactive",
    });
    assert.equal(deactivated.status, 200);
    const blocked = await api(owner, "POST", "/api/hardware/commands", {
      terminalId: branchBridge.terminalId,
      type: "drawer_open",
    });
    assert.equal(blocked.status, 400);
  });

  it("expired commands never reach the bridge and cannot be settled", async () => {
    const job = {
      requestId: crypto.randomUUID(),
      terminalId: bridge.terminalId,
      type: "drawer_open",reason:"Manager expiry check",
    };
    const created = await api(owner, "POST", "/api/hardware/commands", job);
    assert.equal(created.status, 201);
    const commandId = payload<{ data: { id: number } }>(created).data.id;

    // Force expiry directly (TTL clamp is 5s — no sleeping in tests).
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    await client.query(
      "UPDATE hardware_commands SET expires_at = now() - interval '1 second' WHERE id = $1",
      [commandId],
    );
    await client.end();

    const retry = await api(owner, "POST", "/api/hardware/commands", job);
    assert.equal(retry.body.data.id, commandId);
    assert.equal(retry.body.data.status, "expired");
    const claimed = await bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
    const ids = payload<{ data: { id: number }[] }>(claimed).data.map((c) => c.id);
    assert.equal(ids.includes(commandId), false, "expired commands are not delivered");

    const status = await api(owner, "GET", `/api/hardware/commands/${commandId}`);
    assert.equal(payload<{ data: { status: string } }>(status).data.status, "expired");
  });

  it("a swept limbo command can still receive its true late outcome", async () => {
    const created = await api(owner, "POST", "/api/hardware/commands", {
      terminalId: bridge.terminalId,
      type: "drawer_open",reason:"Manager expiry check",
    });
    const commandId = payload<{ data: { id: number } }>(created).data.id;

    await bridgeCall(bridge, "POST", "/api/bridge/commands/claim");

    // The bridge dies mid-flight and the command times out past expiry —
    // the sweep moves received → unknown_outcome.
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    await client.query(
      "UPDATE hardware_commands SET expires_at = now() - interval '1 second' WHERE id = $1",
      [commandId],
    );
    await client.end();
    await bridgeCall(bridge, "POST", "/api/bridge/commands/claim"); // triggers the sweep

    const limbo = await api(owner, "GET", `/api/hardware/commands/${commandId}`);
    assert.equal(payload<{ data: { status: string } }>(limbo).data.status, "unknown_outcome");

    // The bridge comes back and reports what actually happened.
    const late = await bridgeCall(bridge, "POST", `/api/bridge/commands/${commandId}/ack`, {
      status: "failed",
      detail: { reason: "printer offline" },
    });
    assert.equal(late.status, 200, JSON.stringify(late.body));
    const after = await api(owner, "GET", `/api/hardware/commands/${commandId}`);
    assert.equal(payload<{ data: { status: string } }>(after).data.status, "failed");
  });

  it("blocks stale execution and sweeps an interrupted execution without reissuing either command", async () => {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      for (const executing of [false, true]) {
        const created = await api(owner, "POST", "/api/hardware/commands", {
          terminalId: bridge.terminalId, type: "drawer_open", reason:"Timeout test",
        });
        const id = payload<{ data: { id: number } }>(created).data.id;
        const ack = (status: string) => bridgeCall(bridge, "POST", "/api/bridge/commands/" + id + "/ack", { status });
        await bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
        assert.equal((await ack("validated")).status, 200);
        if (executing) assert.equal((await ack("executing")).status, 200);
        await client.query("UPDATE hardware_commands SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
        if (!executing) assert.equal((await ack("executing")).status, 409);
        const claimed = await bridgeCall(bridge, "POST", "/api/bridge/commands/claim");
        assert.ok(!payload<{data: {id: number}[]}>(claimed).data.some(c => c.id === id));
        const status = await api(owner, "GET", "/api/hardware/commands/" + id);
        assert.equal(payload<{data: {status: string}}>(status).data.status, "unknown_outcome");
        assert.equal((await ack("executing")).status, 409);
        assert.equal((await ack(executing ? "completed" : "failed")).status, 200);
      }
    } finally {
      await client.end();
    }
  });

  it("requires a separate manager and explicit release under dual control",async()=>{
    const {pool}=await import("../db/schema/index.js");
    await pool.query(`INSERT INTO role_permissions(role_id,permission_id)
      SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.business_id=$1 AND r.slug='cashier'
        AND p.key='cash_drawer.open_without_sale' ON CONFLICT DO NOTHING`,[owner.businessId]);
    const prior=process.env.EZPOS_DRAWER_SECOND_APPROVER;
    process.env.EZPOS_DRAWER_SECOND_APPROVER="true";
    try{
      const requestId=crypto.randomUUID(),url="/api/hardware/commands";
      const input={requestId,terminalId:bridge.terminalId,type:"drawer_open",reason:"Opening float check"};
      const post=()=>api(cashier,"POST",url,input);
      const pending=await post();
      assert.equal(pending.status,202,JSON.stringify(pending.body));
      assert.equal(pending.body.data.approvalRequired,true);
      assert.equal((await api(cashier,"POST",url+"/approve",{requestId})).status,403);
      assert.equal((await api(other,"POST",url+"/approve",{requestId})).status,409);
      assert.ok((await api(owner,"GET",url+"/approvals")).body.data.some((r:any)=>r.request_id===requestId));
      assert.equal((await api(owner,"POST",url+"/approve",{requestId})).status,200);
      assert.equal((await pool.query("SELECT FROM drawer_requests WHERE request_id=$1",[requestId])).rowCount,0);
      assert.equal((await api(cashier,"POST",url,{...input,reason:"Different request"})).status,409);
      const issued=await post();
      assert.equal(issued.status,201);
      assert.equal((await post()).body.data.id,issued.body.data.id);
      assert.equal((await pool.query("SELECT approver_id FROM drawer_requests WHERE request_id=$1",[requestId])).rows[0].approver_id,owner.userId);
    }finally{
      if(prior===undefined)delete process.env.EZPOS_DRAWER_SECOND_APPROVER;
      else process.env.EZPOS_DRAWER_SECOND_APPROVER=prior;
    }
  });

  it("secret rotation revokes the old bridge credential immediately", async () => {
    const rotated = await api(owner, "POST", `/api/terminals/${bridge.terminalId}/rotate-secret`);
    assert.equal(rotated.status, 200);
    const newSecret = payload<{ data: { secret: string } }>(rotated).data.secret;

    const oldWorks = await fetch(`${baseUrl}/api/bridge/terminal`, {
      headers: bridgeHeaders(bridge),
    });
    assert.equal(oldWorks.status, 401, "the old secret must be dead");

    bridge = { ...bridge, secret: newSecret };
    const self = await bridgeCall(bridge, "GET", "/api/bridge/terminal");
    assert.equal(self.status, 200);
  });

  it("deactivated terminals are locked out; unpaired ones can be deleted", async () => {
    // A fresh unpaired-capable flow: deactivate, verify lockout, delete.
    const second = await pairBridge(owner, `Disposable ${stamp}`);
    const off = await api(owner, "PATCH", `/api/terminals/${second.terminalId}`, {
      status: "inactive",
    });
    assert.equal(off.status, 200);
    const locked = await bridgeCall(second, "GET", "/api/bridge/terminal");
    assert.equal(locked.status, 403);
    const commandBlocked = await api(owner, "POST", "/api/hardware/commands", {
      terminalId: second.terminalId,
      type: "drawer_open",
    });
    assert.equal(commandBlocked.status, 400);

    // Paired terminal with command history cannot be deleted.
    const withHistory = await api(owner, "DELETE", `/api/terminals/${bridge.terminalId}`);
    assert.equal(withHistory.status, 409);

    // An unpaired terminal can be created and deleted via pairing-less flow:
    // use the OTHER business's freshly paired terminal without commands.
    const deletable = await api(other, "DELETE", `/api/terminals/${otherBridge.terminalId}`);
    assert.equal(deletable.status, 200);
    const gone = await bridgeCall(otherBridge, "GET", "/api/bridge/terminal");
    assert.equal(gone.status, 401, "deleted terminal credentials stop working");
    otherBridge = { ...otherBridge, terminalId: -1, secret: "" };
  });
});

/**
 * Stage 5 — cross-mode integration (master prompt §11).
 *
 * Boots the REAL topology on one machine: a CLOUD backend (fresh DB, port
 * :3100) and a LAN backend (fresh DB, port :3200) as two real processes,
 * with the LAN sync agent pointed at the cloud. Every transition in the
 * master prompt's Stage-5 list is driven over real HTTP with real
 * PostgreSQL on both sides — no mocks:
 *
 *   cloud→LAN (bootstrap)         LAN→cloud (push)
 *   offline burst + recovery      local server failure + restart
 *   terminal replacement          old-credential revocation
 *   database recovery (restore ⇒ re-push ⇒ NO duplicates)
 *   LAN→offline→LAN→cloud (offline ops against the LAN server)
 *
 * Verifies the Stage-5 invariant: no transaction is silently lost,
 * duplicated, or incorrectly attributed.
 *
 * Guards: INTEGRATION_TESTS=1 and a dedicated loopback ezpos_test cluster.
 * The three stage databases are recreated at startup and retained for review.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { shopLink } from "./shopLink.js";
import { requireFreePort, topologyUrl } from "./topologyGuard.js";
import { appendFileSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";


const stage5: { lan?: any; lanToken?: string } = {};

// Signal only the child we started. Numeric PIDs may already have been reused.
function stopServer(proc: ChildProcess | null): void {
  if (proc && !proc.killed && proc.exitCode === null && proc.signalCode === null) {
    proc.kill("SIGKILL");
  }
}

const runIntegration =
  process.env.INTEGRATION_TESTS === "1" && Boolean(process.env.DATABASE_URL);

const standbyRequested =
  process.env.EZPOS_TEST_STANDBY_ROOT || process.env.EZPOS_TEST_STANDBY_PORT;
if (standbyRequested && (!runIntegration || !process.env.EZPOS_PITR_TEST_PORT)) {
  throw new Error("Standby validation requires the isolated integration and PITR test setup");
}
const linkRequested = process.env.EZPOS_LINK_DRILL === "1";
const crashMode = process.env.EZPOS_TEST_CHECKOUT_CRASH;
if (crashMode && !["0", "1", "missing", "salvage"].includes(crashMode)) {
  throw new Error("EZPOS_TEST_CHECKOUT_CRASH must be 0, 1, missing or salvage");
}
const salvage = crashMode === "salvage";
const missingCommit = crashMode === "missing" || salvage;
const interruptCheckout = crashMode === "1" || missingCommit;
if (interruptCheckout && (!process.env.EZPOS_TEST_STANDBY_ROOT || !process.env.EZPOS_TEST_STANDBY_PORT ||
    linkRequested || process.env.EZPOS_TEST_ARCHIVE_ROOT || process.env.EZPOS_DESKTOP_LAN_TEST === "1")) {
  throw new Error("In-flight checkout recovery requires the dedicated standby drill alone");
}
if (process.env.EZPOS_TEST_ARCHIVE_ROOT &&
    (!runIntegration || !process.env.EZPOS_PITR_TEST_PORT || standbyRequested || linkRequested)) {
  throw new Error("Run continuous archive recovery alone with the disposable test cluster");
}
if (linkRequested && (!runIntegration || !process.env.EZPOS_PITR_TEST_PORT || standbyRequested)) {
  throw new Error("Run the network exercise alone with the disposable test cluster");
}
const cluster = runIntegration && process.env.EZPOS_PITR_TEST_PORT
  ? (await import(new URL("../../../../infrastructure/local-server/pilot-pitr.mjs",import.meta.url).href)).createPilotCluster()
  : undefined;
const pitr = linkRequested ? undefined : cluster;
const BASE_DB:string = cluster?.url ?? process.env.DATABASE_URL!;
let cloudInterrupted=0,shopInterrupted=0;
const CLOUD_DB = "ezpos_stage_cloud";
const LAN_DB = "ezpos_stage_lan";
const SECOND_DB = "ezpos_stage_lan_b";
function urlFor(db: string): string {
  return runIntegration ? topologyUrl(BASE_DB, db) : "";
}
const CLOUD_URL = urlFor(CLOUD_DB);
const LAN_URL = urlFor(LAN_DB);
const BACKEND_DIR = fileURLToPath(new URL("../..", import.meta.url));
const JWT = "0123456789abcdef0123456789abcdef0123456789abcdef";
const CLOUD_PORT = 3100;
const RUN_STAMP = String(process.ppid);
const CLOUD_LOG = join(tmpdir(), `ezpos-stage5-cloud-${RUN_STAMP}.log`);
const LAN_LOG = join(tmpdir(), `ezpos-stage5-lan-${RUN_STAMP}.log`);
const LAN_PORT = 3200;

// Load tsx in the server itself so there is no launcher process to outlive.
function spawnServer(
  env: Record<string, string>,
  logFd: number,
  detached = false,
): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: BACKEND_DIR,
    env,
    windowsHide: true,
    detached: detached && process.platform !== "win32",
    stdio: ["ignore", logFd, logFd],
  });
}

async function adminClient() {
  const { Client } = await import("pg");
  return new Client({ connectionString: urlFor("postgres") });
}

async function waitFor(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 45_000,
  intervalMs = 500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Queries a TOPOLOGY database (the admin client lives on /postgres). */
async function dbQuery(db: string, text: string, params: unknown[] = []) {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: urlFor(db) });
  await client.connect();
  try {
    return await client.query(text, params as never[]);
  } finally {
    await client.end();
  }
}

// Hold the same exclusive lock as pullBootstrap. Observe the close waiting for
// its shared lock, then prove it has not yet locked the session. A fixed sleep
// could let an unguarded close pass simply because the HTTP handler ran late.
async function closeDuringBootstrap(sessionId: number, submit: () => Promise<{ status: number; json: unknown }>) {
  const { Client } = await import("pg");
  const bootstrap = new Client({ connectionString: LAN_URL });
  await bootstrap.connect();
  try {
    await bootstrap.query("BEGIN");
    await bootstrap.query("SET LOCAL lock_timeout = '15s'");
    await bootstrap.query("SELECT pg_advisory_xact_lock(242, 2)");
    const pending = submit();
    let settled = false;
    const markSettled = () => { settled = true; };
    void pending.then(markSettled, markSettled);
    await waitFor("register close to wait for identity bootstrap", async () => {
      assert.equal(settled, false, "register close finished while bootstrap held the identity lock");
      const waiting = await bootstrap.query(`SELECT FROM pg_locks
        WHERE locktype='advisory' AND classid=242 AND objid=2 AND objsubid=2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND mode='ShareLock' AND NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
      return waiting.rows.length > 0;
    }, 15_000, 25);
    const session = await bootstrap.query(
      "SELECT status FROM register_sessions WHERE id=$1 FOR UPDATE NOWAIT", [sessionId],
    );
    assert.equal(session.rows[0]?.status, "open");
    return pending;
  } finally {
    // Disconnecting releases both locks, including on timeout or assertion failure.
    await bootstrap.end();
  }
}

async function serverUp(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/me`);
    void res;
    return true; // ANY HTTP response means the server is listening
  } catch {
    return false;
  }
}

describe("Stage 5 — cross-mode integration (real cloud + LAN topology)", { skip: !runIntegration }, () => {
  let admin: Awaited<ReturnType<typeof adminClient>>;
  let cloudProc: ChildProcess | null = null;
  let lanProc: ChildProcess | null = null;
  let lanEnv: Record<string, string> = {};

  let agentTerminalId = 0;
  let lanTerminalId = 0;
  let stationCookie = "";
  let ownerRefresh = "";
  let link: Awaited<ReturnType<typeof shopLink>> | undefined;
  // Let the event loop relay enrollment to the cloud during the network drill.
  async function enroll(code: string) {
    await promisify(execFile)(process.execPath, ["--import","tsx","src/store/enroll.ts"], {
      cwd: BACKEND_DIR, env: { ...lanEnv, EZPOS_ENROLL_CODE: code, EZPOS_CONFIRM_BRANCH: businessId + "/" + locationId },
      windowsHide: true, timeout: 60000,
    });
  }
  async function ready() {
    await waitFor("verified LAN server", async () => {
      try { return (await fetch(`http://127.0.0.1:${LAN_PORT}/healthz`)).ok; }
      catch { return false; }
    }, 60000);
  }

  before(async () => {
    console.log("[stage5] before: starting");
    // Never kill an unrelated listener or send it test credentials.
    for (const port of [CLOUD_PORT, LAN_PORT, 3201]) await requireFreePort(port);
    if (linkRequested) link = await shopLink(CLOUD_PORT);
    admin = await adminClient();
    await admin.connect();
    console.log("[stage5] before: admin connected");
    // Fresh topology DBs — drop leftovers, recreate EMPTY (no template: the
    // shared ezpos_test always has concurrent connections in parallel runs).
    for (const db of [CLOUD_DB, LAN_DB, SECOND_DB]) {
      // PostgreSQL must refuse the drop if another run still uses this stage.
      await admin.query(`DROP DATABASE IF EXISTS ${db}`);
      await admin.query(`CREATE DATABASE ${db}`);
    }
    console.log("[stage5] before: DBs created, migrating...");
    for (const db of [CLOUD_DB, LAN_DB, SECOND_DB]) {
      execFileSync(process.execPath, ["scripts/migrate.mjs"], {
        cwd: BACKEND_DIR,
        env: { ...process.env, DATABASE_URL: urlFor(db) },
        stdio: "pipe",
      });
      if (process.env.EZPOS_OPERATION_RECEIPTS === "write") {
        await dbQuery(db, readFileSync(join(BACKEND_DIR, "drafts", "offline-operation-receipts.sql"), "utf8"));
      }
    }
    console.log("[stage5] before: migrations done");
    // Plans must exist before any business can be created.
    const planSql = `INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active,features)
      VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true,'{"multiLocation":true}'::jsonb)
      ON CONFLICT (slug) DO UPDATE SET is_active = true,features=excluded.features`;
    await admin.query(planSql).catch(async () => {
      const { Client } = await import("pg");
      for (const db of [CLOUD_DB, LAN_DB, SECOND_DB]) {
        const c = new Client({ connectionString: urlFor(db) });
        await c.connect();
        await c.query(planSql);
        await c.end();
      }
    });
  });

  after(async () => {
    stopServer(cloudProc);
    stopServer(lanProc);
    link?.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Stage DBs are KEPT after the run for post-mortem inspection — the
    // before() hook drops any leftovers at the start of the next run.
    try {
      void admin;
    } finally {
      try{await admin?.end();}finally{cluster?.stop();}
    }
  });

  // -- cloud seed ---------------------------------------------------------
  let cloudToken = "";
  let ownerUserId = 0;
  let overrideVariantId = 0;
  let salesUserId = 0;
  let businessId = 0;
  let locationId = 0;
  let unitId = 0;
  let variantId = 0;
  let registerId = 0;
  let loadVariant=0,otherRegister=0;
  let counterB:Record<string,string>={};
  const volume=Number(process.env.EZPOS_STAGE_LOAD??12);
  assert.ok(Number.isInteger(volume)&&volume>=2&&volume<=2000,"Use 2 to 2000 synthetic checkouts.");

  async function cloudApi(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`http://127.0.0.1:${CLOUD_PORT}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        // Enrollment blocks this test process while the server's keep-alive
        // timer continues. Do not pool a stale socket across enrollment.
        Connection: "close",
        ...(cloudToken ? { Authorization: `Bearer ${cloudToken}` } : {}),
        ...(businessId ? { "X-Business-Id": String(businessId) } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  it("cloud boots and the shop is seeded on the cloud", async () => {
    const cloudLog = openSync(CLOUD_LOG, "w");
    cloudProc = spawnServer({
      ...process.env,
      PORT: String(CLOUD_PORT),
      DATABASE_URL: CLOUD_URL,
      AUTH_JWT_SECRET: JWT,
      JOBS_ENABLED: "false",
      AUTH_RATE_LIMIT_MAX: "10000",
      EZPOS_SYNC_ENABLED: "false",
      EZPOS_ENROLLMENT_ENABLED: "true",
    }, cloudLog);
    await waitFor("cloud server up", () => {
      if (cloudProc?.exitCode !== null && cloudProc?.exitCode !== undefined) {
        throw new Error(`cloud process exited early (code ${cloudProc.exitCode}) — see ${CLOUD_LOG}`);
      }
      return serverUp(CLOUD_PORT);
    }, 60_000);
    appendFileSync(CLOUD_LOG, `\n[cloud up at ${new Date().toISOString()}]\n`);

    const email = `stage5-${Date.now()}@example.test`;
    const registerRes = await fetch(`http://127.0.0.1:${CLOUD_PORT}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "Stage5 Owner", email, password: "strong-password-123" }),
    });
    assert.equal(registerRes.status, 201);
    const login = await fetch(`http://127.0.0.1:${CLOUD_PORT}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "strong-password-123" }),
    });
    const session = await login.json() as { accessToken: string; user: { id: number } };
    cloudToken = session.accessToken;
    ownerUserId = session.user.id;

    // A freshly spawned server seeds its RBAC catalog asynchronously —
    // retry business creation until the seed lands (max ~15 s).
    let biz: { status: number; json: any } = { status: 0, json: null };
    for (let attempt = 0; attempt < 15; attempt += 1) {
      biz = await cloudApi("POST", "/api/businesses", { name: `Stage5 Biz ${Date.now()}` });
      if (biz.status === 201) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.equal(biz.status, 201, JSON.stringify(biz.json));
    businessId = biz.json.business.id;
    const loc = await cloudApi("POST", "/api/locations", { name: "Main Store" });
    assert.equal(loc.status, 201);
    const locs = await cloudApi("GET", "/api/locations");
    locationId = locs.json.data.find((l: any) => l.name === "Main Store").id;
    const roles = await cloudApi("GET", "/api/roles");
    const cashier = (roles.json.data as { id: number; slug: string }[]).find((role) => role.slug === "cashier")!;
    const salesmanEmail = `stage5-sales-${Date.now()}@example.test`;
    const createdSalesperson = await cloudApi("POST", "/api/users", { fullName: "Stage5 Salesperson", email: salesmanEmail,
      password: "strong-password-123", roleIds: [cashier.id], locationIds: [locationId] });
    assert.equal(createdSalesperson.status, 201, JSON.stringify(createdSalesperson.json));
    salesUserId = (await dbQuery(CLOUD_DB, "SELECT id FROM users WHERE email=$1", [salesmanEmail])).rows[0].id;
    const rule = await cloudApi("POST", "/api/commission/rules", { name: "LAN replay verification", calcMethod: "percentage_of_sales", rate: 10 });
    assert.equal(rule.status, 201, JSON.stringify(rule.json));
    const unit = await cloudApi("POST", "/api/product/unit", { unitName: "Piece", abbreviation: "Pcs" });
    unitId = unit.json.data.value;
    const prod = await cloudApi("POST", "/api/product", {
      name: "Stage5 Product",
      categoryId: null, brandId: null, unitId, description: "", productType: "physical",
      hasVariants: false, trackingType: "none", supplierId: null, status: "active",
      imageUrl: null, imageFile: null, source: "opening",
      variants: [{ sku: "", barcode: null, sellingPrice: 100, alertQuantity: 0, isDefault: true,
        status: "active", imageUrl: null, imageFile: null, batchNumber: "", purchasePrice: 40,
        quantity: 10, expiryDate: null }],
    });
    assert.equal(prod.status, 201);
    const list = await cloudApi("GET", "/api/products");
    const found = (list.json as { id: number; name: string }[]).find((p) => p.name === "Stage5 Product")!;
    const detail = await cloudApi("GET", `/api/product/${found.id}`);
    variantId = (detail.json as { variants: { id: number }[] }).variants[0]!.id;
    const overrideProduct = await cloudApi("POST", "/api/product", {
      name: "Stage5 Override Product",
      categoryId: null, brandId: null, unitId, description: "", productType: "physical",
      hasVariants: false, trackingType: "none", supplierId: null, status: "active",
      imageUrl: null, imageFile: null, source: "opening",
      variants: [{ sku: "", barcode: null, sellingPrice: 100, alertQuantity: 0, isDefault: true,
        status: "active", imageUrl: null, imageFile: null, batchNumber: "", purchasePrice: 40,
        quantity: 10, expiryDate: null }],
    });
    assert.equal(overrideProduct.status, 201, JSON.stringify(overrideProduct.json));
    overrideVariantId = (await dbQuery(CLOUD_DB, `SELECT v.id FROM product_variants v JOIN products p ON p.id=v.product_id
      WHERE p.business_id=$1 AND p.name='Stage5 Override Product'`, [businessId])).rows[0].id;
    const product=await cloudApi("POST","/api/product",{
      name:"Stage10 Checkouts",categoryId:null,brandId:null,unitId,description:"",productType:"physical",
      hasVariants:false,trackingType:"none",supplierId:null,status:"active",imageUrl:null,imageFile:null,source:"opening",
      variants:[{sku:"",barcode:null,sellingPrice:100,alertQuantity:0,isDefault:true,status:"active",imageUrl:null,
        imageFile:null,batchNumber:"",purchasePrice:40,quantity:volume+1,expiryDate:null}]
    });
    assert.equal(product.status,201,JSON.stringify(product.json));
    loadVariant=(await dbQuery(CLOUD_DB,"SELECT v.id FROM product_variants v JOIN products p ON v.product_id=p.id WHERE p.name='Stage10 Checkouts'")).rows[0].id;
    const registerRes2 = await cloudApi("POST", "/api/registers", { name: "Stage5 Drawer" });
    assert.equal(registerRes2.status, 201);
    registerId = registerRes2.json.data.id;

    // A real purchase parent exists only on cloud. The LAN has no purchase history.
    const purchased=await dbQuery(CLOUD_DB,`WITH p AS (
      INSERT INTO purchases(business_id,location_id) VALUES($1,$2) RETURNING id
    ), i AS (INSERT INTO purchase_items(business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost)
      SELECT $1,id,$3,10,10,40 FROM p RETURNING id)
      UPDATE inventory_batches SET purchase_item_id=i.id FROM i WHERE business_id=$1 AND variant_id=$3 RETURNING scan_code`,
      [businessId,locationId,variantId]);
    assert.equal(purchased.rows.length,1);
    const grant = await cloudApi("POST", "/api/devices/issue", { kind: "server", budgetPercent: 100 });
    assert.equal(grant.status, 200, JSON.stringify(grant.json));
    const fingerprint = (await dbQuery(LAN_DB, "SELECT fingerprint FROM store_runtime", [])).rows[0].fingerprint;
    lanEnv = { ...process.env, PORT: String(LAN_PORT), DATABASE_URL: LAN_URL,
      AUTH_JWT_SECRET: JWT, JOBS_ENABLED: "false", AUTH_RATE_LIMIT_MAX: "10000",
      EZPOS_RUNTIME: "store", EZPOS_DATABASE_FINGERPRINT: fingerprint, EZPOS_SYNC_ENABLED: "true",
      EZPOS_SYNC_CLOUD_URL: link?.origin ?? `http://127.0.0.1:${CLOUD_PORT}`, EZPOS_SYNC_INTERVAL_SECONDS: "1" };
    await enroll(grant.json.data.code);
    await assert.rejects(enroll(grant.json.data.code));
    const manager = await cloudApi("GET", "/api/devices");
    agentTerminalId = manager.json.data.server.id;
    assert.equal(manager.json.data.server.generation, 1);
    const terminals = await cloudApi("GET", "/api/terminals");
    assert.ok(!terminals.json.data.some((t: any) => t.id === agentTerminalId));
  });

  it("rotates the stopped server on the same machine without granting stock twice", async () => {
    const rotation = await cloudApi("POST", "/api/devices/issue", {kind:"rotate",confirmed:true});
    assert.equal(rotation.status,200);
    await enroll(rotation.json.data.code);
    assert.equal((await cloudApi("GET", "/api/devices")).json.data.server.generation, 2);
    const row = (await dbQuery(CLOUD_DB,"SELECT reserved_quantity FROM inventory_stock WHERE variant_id=$1",[variantId])).rows[0];
    assert.equal(Number(row.reserved_quantity),10);
    const denied = await cloudApi("POST","/api/sales",{
      saleDate:new Date().toISOString(), customerId:null, discount:null, vatPercent:0,
      payments:[{method:"cash",amount:100,tendered:100}], idempotencyKey:"cloud-reservation-check",
      items:[{variantId, quantity:1, unitPrice:100, discount:null}],
    });
    assert.equal(denied.status,409,JSON.stringify(denied.json));
  });

  it("cloud→LAN: the LAN server bootstraps identity, catalog, stock and logins", async () => {
    const lanLog = openSync(LAN_LOG, "w");
    lanProc = spawnServer(lanEnv, lanLog, true);
    await ready();
    appendFileSync(LAN_LOG, `\n[lan up at ${new Date().toISOString()}]\n`);
    // First sweeps: identity + catalog + stock land locally.
    await waitFor("LAN catalog synced", async () => {
      const { Client } = await import("pg");
      const c = new Client({ connectionString: LAN_URL });
      await c.connect();
      const { rows } = await c.query(`SELECT quantity FROM inventory_stock WHERE variant_id = $1`, [variantId]);
      await c.end();
      return rows.length === 1 && Number(rows[0].quantity) === 10;
    });

    const lan = async (
      method: string,
      path: string,
      body?: unknown,
      tokenOrHeaders?: string | Record<string, string>,
    ) => {
      const extra =
        typeof tokenOrHeaders === "string"
          ? { Authorization: `Bearer ${tokenOrHeaders}` }
          : (tokenOrHeaders ?? {});
      const res = await fetch(`http://127.0.0.1:${LAN_PORT}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(stationCookie ? { Cookie: stationCookie, "X-Terminal-Id": String(lanTerminalId) } : {}),
          ...extra,
          "X-Business-Id": String(businessId),
          "X-Location-Id": String(locationId),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => null), cookie: res.headers.get("set-cookie")?.split(";")[0] };
    };

    // Provision an independent store credential in the isolated LAN fixture.
    const meOnCloud = await cloudApi("GET", "/api/auth/me");
    const ownerEmail = meOnCloud.json.user.email;
    const denied = await lan("POST", "/api/auth/login", { email: ownerEmail, password: "strong-password-123" });
    assert.equal(denied.status, 401);
    const staff = await cloudApi("POST", "/api/devices/issue", { kind: "staff", email: ownerEmail });
    assert.equal(staff.status, 200, JSON.stringify(staff.json));
    const activate = await lan("POST", "/api/devices/staff", { email: ownerEmail,
      code: staff.json.data.code, password: "store-only-test-password" });
    assert.equal(activate.status, 200, JSON.stringify(activate.json));
    const lanLogin = await fetch(`http://127.0.0.1:${LAN_PORT}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: ownerEmail, password: "store-only-test-password" }),
    });
    assert.equal(lanLogin.status, 200, "offline login works with a store credential");
    const lanToken = ((await lanLogin.json()) as { accessToken: string }).accessToken;
    const refresh = await lan("POST","/api/auth/refresh",undefined, { Cookie: lanLogin.headers.get("set-cookie")!.split(";")[0]! });
    assert.equal(refresh.status,200);
    ownerRefresh = refresh.cookie!;
    assert.ok(ownerRefresh);
    const lanMe = await lan("GET", "/api/auth/me", undefined, lanToken);
    assert.equal(lanMe.json?.user?.email, ownerEmail);

    assert.equal((await lan("POST", "/api/auth/register", {})).status, 404);
    assert.equal((await lan("GET", "/api/sync/bootstrap/v2", undefined, lanToken)).status, 404);
    const accessible = await lan("GET","/api/accessible-locations",undefined,lanToken);
    assert.deepEqual(accessible.json.data.map((r: {id:number}) => r.id),[locationId]);
    const profile = await lan("GET","/api/store/profile");
    assert.equal(profile.json.ready,true);
    assert.equal((await lan("GET","/api/pos-settings",undefined,lanToken)).json.data.storeMode,true);
    const counter = await lan("POST", "/api/terminals", { name: "Sales counter" }, lanToken);
    assert.equal(counter.status, 201, JSON.stringify(counter.json));
    lanTerminalId = counter.json.data.id;
    const invitation = await lan("POST", "/api/devices/issue", { kind: "station", terminalId: lanTerminalId }, lanToken);
    assert.equal(invitation.status, 200, JSON.stringify(invitation.json));
    const claim = { businessId, locationId, code: invitation.json.data.code, terminalId: lanTerminalId };
    assert.equal((await lan("POST", "/api/devices/station", { ...claim, locationId: locationId+1 }, lanToken)).status, 403);
    const station = await lan("POST", "/api/devices/station", claim, lanToken);
    assert.equal(station.status, 200, JSON.stringify(station.json));
    assert.equal((await lan("POST", "/api/devices/station", claim, lanToken)).status, 409);
    const noCookie = await lan("GET","/api/offline/session",undefined,
      {Authorization:"Bearer "+lanToken,"X-Terminal-Id":String(lanTerminalId)});
    assert.equal(noCookie.status,403);
    stationCookie = station.cookie!;
    assert.ok(stationCookie);
    const lock = await dbQuery(LAN_DB, "SELECT pg_try_advisory_lock(242,1) AS acquired", []);
    assert.equal(lock.rows[0].acquired, false);
    assert.equal((await cloudApi("POST", "/api/devices/issue", {kind:"server",budgetPercent:10})).status, 409);
    // LAN can read the synced catalog.
    const lanProducts = await lan("GET", "/api/products", undefined, lanToken);
    assert.ok(
      (lanProducts.json as { id: number }[]).some((p) => p.id === variantId),
      "catalog visible on LAN",
    );
    const customer = await lan("POST", "/api/customers", { name: "LAN credit test", phone: "1722012345" }, lanToken);
    assert.equal(customer.status, 201);
    const due = await lan("POST", "/api/sales", {
      saleDate: new Date().toISOString(), customerId: customer.json.id,
      payments: [{ method: "due", amount: 100 }], discount: null, vatPercent: 0,
      idempotencyKey: "lan-credit-disabled", items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    }, lanToken);
    assert.equal(due.status, 409, JSON.stringify(due.json));
    assert.match(due.json.message, /credit sales are paused/i);
    stage5.lan = lan;
    stage5.lanToken = lanToken;
  });

  // Opt-in standalone run after the three bootstrap tests. Uses separate
  // packaged app profiles and the same disposable cloud and LAN databases.
  if (process.env.EZPOS_DESKTOP_LAN_TEST === "1")
    it("Windows tills retain receipts through both outages", async () => {
      const { lan, lanToken } = stage5;
      const { createRequire } = await import("node:module");
      const { mkdtempSync } = await import("node:fs");
      const { _electron } = createRequire(join(BACKEND_DIR, "../web-pos/package.json"))("playwright");
      const executablePath = process.env.EZPOS_PILOT_EXE;
      assert.ok(executablePath);
      const email = async (id: number) =>
        (await dbQuery(CLOUD_DB, "SELECT email FROM users WHERE id=$1", [id])).rows[0].email;
      const staff = await email(salesUserId),
        owner = await email(ownerUserId);
      const ticket = await cloudApi("POST", "/api/devices/issue", { kind: "staff", email: staff });
      const password = "cashier-local-test-password";
      assert.equal(
        (await lan("POST", "/api/devices/staff", { email: staff, password, code: ticket.json.data.code }))
          .status,
        200,
      );
      const other = await cloudApi("POST", "/api/registers", { name: "Windows B" });
      assert.equal(other.status, 201);
      const drawers = [registerId, other.json.data.id];
      await waitFor(
        "second drawer",
        async () => !!(await dbQuery(LAN_DB, "SELECT FROM registers WHERE id=$1", [drawers[1]])).rowCount,
      );
      const apps: any[] = [],
        pages: any[] = [];
      const counters: number[] = [];
      const origin = "http://127.0.0.1:" + LAN_PORT;
      try {
        for (const [i, user] of [owner, staff].entries()) {
          const terminal = await lan("POST", "/api/terminals", { name: "Windows " + i }, lanToken);
          assert.equal(terminal.status, 201);
          const terminalId = terminal.json.data.id;
          counters.push(terminalId);
          const invitation = await lan(
            "POST",
            "/api/devices/issue",
            { kind: "station", terminalId },
            lanToken,
          );
          assert.equal(invitation.status, 200);
          const dir = mkdtempSync(join(tmpdir(), "ezpos-lan-"));
          const app: any = await _electron.launch({
            executablePath,
            args: ["--user-data-dir=" + dir],
            timeout: 20000,
          });
          apps.push(app);
          const page: any = await app.firstWindow();
          pages.push(page);
          await page.getByText(/Local storage ready/).waitFor({ timeout: 25000 });
          for (const [key, value] of Object.entries({
            origin,
            businessId,
            locationId,
            terminalId,
            code: invitation.json.data.code,
            email: user,
            password: i ? password : "store-only-test-password",
          }))
            await page.locator('input[name="' + key + '"]').fill(String(value));
          await page.locator('input[type="checkbox"]').check();
          await page.locator('button[type="submit"]').click();
          await page.getByText("Stage10 Checkouts", { exact: true }).first().waitFor({ timeout: 15000 });
        }
        const run = process.env.EZPOS_RECONCILIATION_RUN;
        const history: { shift_id: number; origin_uuid: string; idempotency_key: string }[] = [];
        if (run) assert.equal(volume, 12, "Reconciliation uses the default 13 opening units");
        for (let close = 1; close <= (run ? 3 : 1); close++) {
          for (const [i, page] of pages.entries()) {
            if (close > 1) {
              await page.reload();
              await page.getByText("Stage10 Checkouts", { exact: true }).first().waitFor({ timeout: 15000 });
            }
            const opened: number = await page.evaluate(
              async (drawer: number) =>
                (
                  await fetch("/api/registers/" + drawer + "/open", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ openingCash: 0 }),
                  })
                ).status,
              drawers[i],
            );
            assert.equal(opened, 201);
          }
          stopServer(cloudProc);
          cloudProc = null;
          await waitFor("WAN unavailable", async () => !(await serverUp(CLOUD_PORT)), 15000);
          const disrupted = performance.now();
          const keys: string[] = await Promise.all(
            pages.map(async (page) => {
              await page.getByText("Stage10 Checkouts", { exact: true }).first().click();
              await page.getByRole("button", { name: /charge customer/i }).click({ timeout: 8000 });
              await page.getByRole("spinbutton", { name: "Cash Receive" }).fill("120", { timeout: 8000 });
              const reply = page.waitForResponse((r: any) => r.url().endsWith("/api/sales"), {
                timeout: 12000,
              });
              await page.getByRole("button", { name: "Confirm Payment" }).click();
              const res = await reply;
              assert.equal(res.status(), 201);
              return res.request().postDataJSON().idempotencyKey;
            }),
          );
          assert.equal(new Set(keys).size, 2);
          const rows = async (db: string, filter = keys) =>
            (
              await dbQuery(
                db,
                `SELECT r.origin_uuid,r.digest,r.shift_id,r.counter_id,
                s.cashier_user_id,s.idempotency_key,s.final_total::float8 AS total,s.due_amount::float8 AS due,
                p.amount::float8 AS paid,p.payment_method
                FROM accepted_receipts r
                JOIN sales s ON r.sale_id=s.id AND s.business_id=r.business_id
                JOIN sale_payments p ON p.sale_id=s.id AND p.business_id=s.business_id
                WHERE s.idempotency_key=ANY($1::text[]) ORDER BY array_position($1::text[],s.idempotency_key)`,
                [filter],
              )
            ).rows;
          const receipts = await rows(LAN_DB);
          assert.equal(receipts.length, 2);
          assert.deepEqual(
            receipts.map((r) => r.idempotency_key),
            keys,
          );
          assert.deepEqual(
            receipts.map((r) => Number(r.counter_id)),
            counters,
          );
          assert.deepEqual(
            receipts.map((r) => r.cashier_user_id),
            [ownerUserId, salesUserId],
          );
          assert.equal(new Set(receipts.map((r) => r.shift_id)).size, 2);
          assert.ok(
            receipts.every(
              (r) => r.paid === 100 && r.total === 100 && r.due === 0 && r.payment_method === "cash",
            ),
          );
          const deliveries = async () =>
            (
              await dbQuery(
                LAN_DB,
                `SELECT s.synced_at IS NOT NULL AS synced,
                o.state='acknowledged' AS settled FROM sales s JOIN sync_outbox o
                ON o.kind='sale' AND o.local_id=s.id WHERE s.idempotency_key=ANY($1::text[])`,
                [keys],
              )
            ).rows;
          assert.deepEqual(await deliveries(), Array(2).fill({ synced: false, settled: false }));
          assert.equal((await rows(CLOUD_DB)).length, 0);
          stopServer(lanProc);
          lanProc = null;
          await waitFor("shop unavailable", async () => !(await serverUp(LAN_PORT)), 15000);
          for (const page of pages) {
            assert.equal(await page.evaluate(async () => (await fetch("/api/products")).status), 503);
            assert.equal(await page.evaluate(() => (window as any).ezposDesktop.pending()), null);
          }
          cloudProc = spawnServer(
            {
              ...process.env,
              PORT: String(CLOUD_PORT),
              DATABASE_URL: CLOUD_URL,
              AUTH_JWT_SECRET: JWT,
              JOBS_ENABLED: "false",
              EZPOS_SYNC_ENABLED: "false",
              EZPOS_ENROLLMENT_ENABLED: "true",
            },
            openSync(CLOUD_LOG, "a"),
          );
          await waitFor("cloud restored", () => serverUp(CLOUD_PORT), 60000);
          lanProc = spawnServer(lanEnv, openSync(LAN_LOG, "a"), true);
          await ready();
          await waitFor("confirmed cloud receipts", async () => (await rows(CLOUD_DB)).length === 2, 60000);
          assert.deepEqual(await rows(CLOUD_DB), receipts);
          await waitFor(
            "both LAN acknowledgements",
            async () => (await deliveries()).filter((r) => r.synced && r.settled).length === 2,
          );
          const recoveryMs = Math.ceil(performance.now() - disrupted);
          for (const [i, page] of pages.entries()) {
            assert.equal(await page.evaluate(async () => (await fetch("/api/products")).status), 200);
            const closed = await page.evaluate(async () => {
              const current = (await (await fetch("/api/sessions/current")).json()).data;
              const response = await fetch("/api/sessions/" + current.id + "/close", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ countedCash: 100 }),
              });
              return { id: current.id, status: response.status };
            });
            assert.equal(closed.id, receipts[i].shift_id);
            assert.equal(closed.status, 200);
          }
          history.push(...receipts);
          const shifts = history.map((r) => r.shift_id);
          const count = close * 2;
          assert.equal(new Set(shifts).size, count);
          assert.equal(new Set(history.map((r) => r.origin_uuid)).size, count);
          const evidence = async (db: string) =>
            (
              await dbQuery(
                db,
                `SELECT event_id,session_id,evidence
                FROM shift_history WHERE session_id=ANY($1::int[]) AND evidence->>'status'='closed'
                ORDER BY session_id`,
                [shifts],
              )
            ).rows;
          const closes = await evidence(LAN_DB);
          assert.equal(closes.length, count);
          const balanced = await dbQuery(
            LAN_DB,
            `SELECT id FROM register_sessions
                WHERE business_id=$1 AND id=ANY($2::int[]) AND terminal_id=ANY($3::int[])
                AND status='closed' AND opening_cash=0 AND counted_cash=100 AND expected_cash=100 AND difference=0`,
            [businessId, shifts, counters],
          );
          assert.equal(balanced.rowCount, count);
          if (run) {
            const transactions = await dbQuery(
              LAN_DB,
              `SELECT t.session_id, t.amount::float8 cash,
                  s.idempotency_key FROM register_transactions t
                  LEFT JOIN sales s ON s.business_id=t.business_id AND t.reference_id=s.id
                  WHERE t.business_id=$1 AND t.type IN ('sale','cash_refund')
                  ORDER BY t.session_id`,
              [businessId],
            );
            assert.deepEqual(
              transactions.rows,
              history
                .map((r) => ({
                  session_id: r.shift_id,
                  cash: 100,
                  idempotency_key: r.idempotency_key,
                }))
                .sort((a, b) => a.session_id - b.session_id),
            );
          }
          assert.deepEqual(new Set(closes.map((row) => row.session_id)), new Set(shifts));
          assert.ok(
            closes.every((row) => row.evidence.difference != null && Number(row.evidence.difference) === 0),
          );
          await waitFor("replicated closes", async () => (await evidence(CLOUD_DB)).length === count, 60000);
          assert.deepEqual(await evidence(CLOUD_DB), closes);
          await waitFor(
            "counter shift acknowledgements",
            async () =>
              (
                await dbQuery(
                  LAN_DB,
                  `
                SELECT 1 FROM shift_history h LEFT JOIN shift_delivery d USING(event_id)
                WHERE h.session_id=ANY($1::int[]) AND d.event_id IS NULL`,
                  [shifts],
                )
              ).rowCount === 0,
            60000,
          );
          for (const db of [LAN_DB, CLOUD_DB]) {
            assert.deepEqual(
              await rows(
                db,
                history.map((r) => r.idempotency_key),
              ),
              history,
            );
            if (run) {
              const ledger = await dbQuery(
                db,
                `SELECT count(*)::int sales, count(distinct invoice_number)::int invoices,
                    sum(final_total)::float8 gross,sum(due_amount)::float8 due,
                    (SELECT count(*)::int FROM sale_payments WHERE business_id=$1) payments,
                    (SELECT count(*)::int FROM sale_refunds WHERE business_id=$1) refunds,
                    (SELECT count(*)::int FROM inventory_reservations WHERE business_id=$1) reservations,
                    (SELECT count(*)::int FROM inventory_movements WHERE business_id=$1 AND movement_type='sale') movements,
                    (SELECT count(distinct reference_id)::int FROM inventory_movements WHERE business_id=$1 AND variant_id=$2 AND movement_type='sale' AND quantity=1) sold,
                    (SELECT count(*)::int FROM inventory_movements WHERE business_id=$1 AND movement_type='return') returns
                    FROM sales WHERE business_id=$1`,
                [businessId, loadVariant],
              );
              assert.deepEqual(ledger.rows, [
                {
                  sales: count,
                  invoices: count,
                  gross: 100 * count,
                  due: 0,
                  payments: count,
                  refunds: 0,
                  reservations: 0,
                  movements: count,
                  sold: count,
                  returns: 0,
                },
              ]);
            }
            // Cloud holds the shop's remaining budget against double sale.
            // Only the LAN copy can spend these units. Neither has an online order.
            const stock = await dbQuery(
              db,
              `SELECT s.quantity::float8 units,s.reserved_quantity::float8 reserved,b.remaining::float8 assigned
                FROM inventory_stock s JOIN store_budget b USING(business_id,location_id,variant_id)
                WHERE s.business_id=$1 AND s.variant_id=$2`,
              [businessId, loadVariant],
            );
            const units = volume + 1 - count;
            assert.deepEqual(stock.rows, [{ units, reserved: db === CLOUD_DB ? units : 0, assigned: units }]);
          }
          assert.deepEqual(await deliveries(), Array(2).fill({ synced: true, settled: true }));
          if (run) {
            await waitFor(
              "empty shop queue",
              async () =>
                (
                  await dbQuery(
                    LAN_DB,
                    "SELECT 1 FROM sync_outbox WHERE state IS DISTINCT FROM 'acknowledged'",
                  )
                ).rowCount === 0,
              30000,
            );
            console.log(
              "RECONCILED_CLOSE",
              JSON.stringify({
                run,
                group: "lan",
                close,
                drawers: count,
                sales: count,
                gross: 100 * count,
                paid: 100 * count,
                refunds: 0,
                cash: 100 * count,
                due: 0,
                confirmed: 0,
                released: 0,
                reserved: 0,
                shopBudget: volume + 1 - count,
                sold: count,
                returned: 0,
                stock: volume + 1 - count,
                pending: 0,
                oldestMs: null,
                recoveryMs,
              }),
            );
          } else
            console.log(
              "LAN_PILOT",
              JSON.stringify({
                counters: 2,
                closes: 2,
                cash: 200,
                queuedDuringOutage: 2,
                pending: 0,
                remaining: volume + 1 - count,
              }),
            );
        }
      } finally {
        await Promise.allSettled(apps.map((app) => app.close()));
      }
    });

  it("preserves purchased batch identity without replicating purchase parents",async()=>{
    const read=(db:string)=>dbQuery(db,"SELECT id,scan_code,purchase_item_id FROM inventory_batches WHERE variant_id=$1",[variantId]);
    const local=(await read(LAN_DB)).rows[0], cloud=(await read(CLOUD_DB)).rows[0];
    assert.ok(cloud.purchase_item_id);
    assert.deepEqual(local,{...cloud,purchase_item_id:null});
  });

  it("rolls back local stock and checkout when event persistence fails before commit", async () => {
    const {lan,lanToken}=stage5;
    const stock = async () => (await dbQuery(LAN_DB,`SELECT s.quantity,b.remaining FROM inventory_stock s
      JOIN store_budget b USING(business_id,location_id,variant_id) WHERE s.variant_id=$1`,[variantId])).rows;
    const before = await stock();
    await dbQuery(LAN_DB,"ALTER TABLE sync_outbox ADD CONSTRAINT test_capture_failure CHECK (kind<>'sale') NOT VALID",[]);
    try {
      const failed=await lan("POST","/api/sales",{saleDate:new Date().toISOString(),customerId:null,
        payments:[{method:"cash",amount:100,tendered:100}],discount:null,vatPercent:0,
        idempotencyKey:"rollback-on-event-failure",items:[{variantId,quantity:1,unitPrice:100,discount:null}]},lanToken);
      assert.ok(failed.status>=400);
      assert.deepEqual(await stock(),before);
      assert.equal((await dbQuery(LAN_DB,"SELECT id FROM sales WHERE idempotency_key='rollback-on-event-failure'",[])).rows.length,0);
    } finally {await dbQuery(LAN_DB,"ALTER TABLE sync_outbox DROP CONSTRAINT test_capture_failure",[]);}
  });

  it("LAN→cloud: a LAN sale syncs once, attributed and stock-consistent", async () => {
    const { lan, lanToken } = stage5;
    await pitr?.base();
    const key = `stage5-sale-${Date.now()}`;
    const sale = await lan("POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: 400, tendered: 400 }],
      discount: null,
      vatPercent: 0,
      idempotencyKey: key,
      commissionSplit: [{ userId: salesUserId, shareBps: 6000 }, { userId: ownerUserId, shareBps: 4000 }],
      items: [{ variantId, quantity: 3, unitPrice: 100, discount: null },
        { variantId: overrideVariantId, quantity: 1, unitPrice: 100, discount: null, salespersonUserId: ownerUserId }],
    }, lanToken);
    assert.equal(sale.status, 201, JSON.stringify(sale.json));

    // Cloud receives exactly one replica within a sweep or two.
    await waitFor("cloud replica", async () => {
      const { rows } = await dbQuery(CLOUD_DB,
        `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND idempotency_key = $2 AND channel = 'offline'`,
        [businessId, key],
      );
      return rows[0].n === 1;
    });
    const cloudStock = await dbQuery(CLOUD_DB, 
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variantId, businessId],
    );
    assert.equal(Number(cloudStock.rows[0].quantity), 7, "cloud stock deducted once");
    // LAN marks it synced; repeated sweeps do NOT duplicate.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const replicas = await dbQuery(CLOUD_DB, 
      `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND idempotency_key = $2`,
      [businessId, key],
    );
    assert.equal(replicas.rows[0].n, 1, "no duplicate on repeated sweeps");
    const cloudSale = (await dbQuery(CLOUD_DB, `SELECT id,cashier_user_id,commission_attribution FROM sales WHERE business_id=$1 AND idempotency_key=$2`,
      [businessId,key])).rows[0];
    assert.equal(cloudSale.cashier_user_id, ownerUserId);
    const receipt=(await dbQuery(LAN_DB,`SELECT s.invoice_number,o.receipt,o.document FROM sales s
      JOIN sync_outbox o ON o.local_id=s.id AND o.kind='sale' AND o.business_id=s.business_id
      WHERE s.idempotency_key=$1`,[key])).rows[0];
    assert.equal(receipt.receipt.remoteId,cloudSale.id);
    assert.equal(receipt.receipt.reference,receipt.invoice_number);
    assert.equal(receipt.document.counterId,lanTerminalId);
    assert.equal(receipt.document.userId,ownerUserId);
    assert.equal(receipt.receipt.invoiceNumber,(await dbQuery(CLOUD_DB,"SELECT invoice_number FROM sales WHERE id=$1",[cloudSale.id])).rows[0].invoice_number);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT id FROM customers WHERE name='LAN credit test'",[])).rows.length,1,
      "standalone customer uploads without a sale");
    assert.deepEqual(cloudSale.commission_attribution.map(({ userId,shareBps }: { userId: number; shareBps: number }) => ({ userId,shareBps })),
      [{ userId:salesUserId, shareBps:6000 }, { userId:ownerUserId, shareBps:4000 }]);
    assert.deepEqual((await dbQuery(CLOUD_DB, `SELECT commission_user_id FROM sale_items WHERE business_id=$1 AND sale_id=$2 ORDER BY id`,
      [businessId,cloudSale.id])).rows, [{ commission_user_id:null }, { commission_user_id:ownerUserId }]);
    assert.deepEqual((await dbQuery(CLOUD_DB, `SELECT salesperson_user_id,amount::float AS amount FROM commission_entries
      WHERE business_id=$1 AND sale_id=$2 ORDER BY salesperson_user_id`, [businessId,cloudSale.id])).rows,
    [{ salesperson_user_id:ownerUserId,amount:22 }, { salesperson_user_id:salesUserId,amount:18 }]);
  });

  it("records opening, paid in/out, counted cash and variance once without drawer actions",async()=>{
    const {lan,lanToken}=stage5;
    const post=(path:string,body:any)=>lan("POST",path,body,lanToken);
    const opened=await post("/api/registers/"+registerId+"/open",{openingCash:100});
    assert.equal(opened.status,201,JSON.stringify(opened.json));
    const id=opened.json.data.id;
    const path="/api/sessions/"+id;
    assert.equal((await post(path+"/cash-movement/",{type:"cash_in",amount:1})).status,409);
    assert.equal((await post("/api/offline/sync/",{ops:[{type:"unsupported"}]})).status,409);
    await dbQuery(LAN_DB,"INSERT INTO sync_state(stream,updated_at) VALUES ('backup_verified',now()-interval '2 days')",[]);
    for(const type of ["cash_in","cash_out"]){
      const movement={operationId:crypto.randomUUID(),type,amount:type==="cash_in"?50:20,note:"Shift test"};
      const reply=await post(path+"/cash-movement",movement);
      assert.equal(reply.status,200,JSON.stringify(reply.json));
      assert.equal((await post(path+"/cash-movement",movement)).status,409);
    }
    const close = await closeDuringBootstrap(id, () =>
      post(path + "/close", { countedCash: 129, notes: "test variance" }),
    );
    assert.equal(close.status,200,JSON.stringify(close.json));
    const changes=async(db:string)=>(await dbQuery(db,"SELECT event_id,category,evidence FROM shift_history WHERE session_id=$1 ORDER BY sequence",[id])).rows;
    const rows=await changes(LAN_DB);
    assert.equal(rows.filter(r=>r.category==="movement").length,2);
    const closures = rows.filter(r => r.category === "session" && r.evidence.status === "closed");
    assert.equal(closures.length, 1);
    const closed = closures[0];
    assert.equal(Number(closed?.evidence.difference),-1);
    await waitFor("shift receipt",async()=>(await changes(CLOUD_DB)).length===rows.length);
    assert.deepEqual(await changes(CLOUD_DB),rows);
    await dbQuery(LAN_DB,"DELETE FROM shift_delivery");
    await waitFor("shift retry",async()=>(await dbQuery(LAN_DB,"SELECT * FROM shift_delivery")).rows.length===rows.length);
    assert.deepEqual(await changes(CLOUD_DB),rows);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT * FROM hardware_commands")).rowCount,0);
    const sign=(body:any)=>post("/api/sync/signoff",body);
    const details={close:closed.event_id,browsersChecked:true,explanation:"Opening count variance investigated"};
    assert.equal((await sign({...details,browsersChecked:false})).status,400);
    assert.equal((await sign({...details,explanation:""})).status,409);
    const signed=await sign(details);
    assert.equal(signed.status,200,JSON.stringify(signed.json));
    assert.equal((await sign(details)).status,200);
    assert.equal((await sign({...details,explanation:"Changed explanation"})).status,409);
    await waitFor("verified shift signoff",async()=>!!(await dbQuery(CLOUD_DB,
      "SELECT FROM shift_signoffs WHERE close_event=$1 AND explanation=$2",[details.close,details.explanation])).rowCount);
    const online=await lan("GET","/api/sync/operations",undefined,lanToken);
    assert.equal(online.status,200,JSON.stringify(online.json));
    assert.equal(online.json.data.ready,true);
    assert.equal(online.json.data.store,true);
    const review=await lan("GET","/api/sync/review",undefined,lanToken);
    assert.equal(review.status,200,JSON.stringify(review.json));
    assert.equal(review.json.data.shifts[0].delivered,true);
    const fleet=await cloudApi("GET","/api/sync/fleet");
    assert.equal(fleet.status,200,JSON.stringify(fleet.json));
    assert.equal(fleet.json.data[0].location,locationId);
    assert.equal(fleet.json.data[0].summary.protocol,1);
    assert.ok(fleet.json.data[0].summary.backupVerified);
    assert.equal(fleet.json.data[0].state,"backup overdue");
    assert.equal(fleet.json.data[0].summary.certificateExpires,null);
    assert.equal((await post("/api/sync/support",{consent:false})).status,400);
    const exported=await post("/api/sync/support",{consent:true});
    assert.equal(exported.status,200,JSON.stringify(exported.json));
    assert.deepEqual(Object.keys(exported.json.data).sort(),["commands","generated","profile","reference","states"]);
    assert.equal((await dbQuery(LAN_DB,"SELECT id FROM audit_log WHERE action='support.export'")).rowCount,1);
    const cap=(await lan("GET","/api/pos-settings",undefined,lanToken)).json.data.capabilities;
    assert.equal(cap.receiving,false);
    assert.equal(cap.credit,false);
    assert.equal((await post("/api/expenses",{})).status,404);
  });

  if (interruptCheckout) {
    it(
      salvage
        ? "in-flight checkout: recover the missing commit from the fenced primary's surviving log"
        : missingCommit
          ? "in-flight checkout: missing commit prevents reopening after primary loss"
          : "in-flight checkout: two retries after primary loss recover a single original cash receipt",
      async () => {
        assert.ok(pitr?.streaming);
        const { lan, lanToken } = stage5;
        const post = (body: unknown) => lan("POST", "/api/sales", body, lanToken);
        const basket = () => ({
          saleDate: new Date().toISOString(),
          customerId: null,
          discount: null,
          vatPercent: 0,
          payments: [{ method: "cash", amount: 100, tendered: 100 }],
          idempotencyKey: crypto.randomUUID(),
          items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
        });
        const first = basket(),
          uncertain = basket(),
          fresh = basket();
        const keys = [first.idempotencyKey, uncertain.idempotencyKey, fresh.idempotencyKey];
        const stock = async (db: string) =>
          Number(
            (
              await dbQuery(
                db,
                "SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2",
                [businessId, variantId],
              )
            ).rows[0].quantity,
          );
        const initial = await stock(CLOUD_DB);
        assert.equal(await stock(LAN_DB), initial);
        cloudInterrupted = performance.now();
        stopServer(cloudProc);
        cloudProc = null;
        await waitFor("cloud interrupted", async () => !(await serverUp(CLOUD_PORT)), 15000);
        assert.equal((await post(first)).status, 201);
        const prior = (
          await dbQuery(LAN_DB, "SELECT sync_uuid,invoice_number FROM sales WHERE idempotency_key=$1", [
            keys[0],
          ])
        ).rows[0];
        assert.ok(prior?.sync_uuid && prior.invoice_number);
        await admin.end();
        const result = await pitr.crashDuringSale(
          uncertain.idempotencyKey,
          () => post(uncertain),
          async () => {
            stopServer(lanProc);
            lanProc = null;
            await waitFor(
              "both checkout processes stopped",
              async () => !(await serverUp(LAN_PORT)) && !(await serverUp(CLOUD_PORT)),
            );
          },
          missingCommit ? prior : undefined,
          salvage,
        );
        if (missingCommit && !salvage) {
          assert.equal(result.blocked, true);
          assert.equal(await serverUp(LAN_PORT), false);
          assert.equal(await serverUp(CLOUD_PORT), false);
          return;
        }
        const { start, receipt } = result;
        admin = await adminClient();
        await admin.connect();
        assert.deepEqual(
          (
            await dbQuery(LAN_DB, "SELECT sync_uuid,invoice_number FROM sales WHERE idempotency_key=$1", [
              keys[0],
            ])
          ).rows,
          [prior],
        );
        assert.equal(await stock(LAN_DB), initial - 2);
        lanProc = spawnServer(lanEnv, openSync(LAN_LOG, "a"), true);
        await ready();
        const retries = await Promise.all([post(uncertain), post(uncertain)]);
        for (const retry of retries) {
          assert.equal(retry.status, 201, JSON.stringify(retry.json?.message));
          assert.equal(retry.json.data.sale.id, receipt.id);
          assert.equal(retry.json.data.sale.invoiceNumber, receipt.invoice_number);
          assert.equal(retry.json.data.paidAmount, 100);
        }
        const changed = await post({
          ...uncertain,
          payments: [{ method: "cash", amount: 200, tendered: 200 }],
          items: [{ variantId, quantity: 2, unitPrice: 100, discount: null }],
        });
        assert.equal(changed.status, 409, "A different basket cannot reuse the interrupted operation key");
        assert.equal(await stock(LAN_DB), initial - 2);
        const saved = (
          await dbQuery(
            LAN_DB,
            `SELECT s.id,s.invoice_number,s.sync_uuid,o.event_id,r.digest,
              p.amount::float8 AS paid,i.quantity::float8 AS units FROM sales s
              JOIN sync_outbox o ON o.kind='sale' AND o.local_id=s.id JOIN accepted_receipts r ON r.sale_id=s.id
              JOIN sale_payments p ON p.sale_id=s.id JOIN sale_items i ON i.sale_id=s.id
              WHERE s.idempotency_key=$1 AND s.synced_at IS NULL`,
            [keys[1]],
          )
        ).rows;
        assert.deepEqual(saved, [receipt]);
        cloudProc = spawnServer(
          {
            ...process.env,
            PORT: String(CLOUD_PORT),
            DATABASE_URL: CLOUD_URL,
            AUTH_JWT_SECRET: JWT,
            JOBS_ENABLED: "false",
            AUTH_RATE_LIMIT_MAX: "10000",
            EZPOS_SYNC_ENABLED: "false",
            EZPOS_ENROLLMENT_ENABLED: "true",
          },
          openSync(CLOUD_LOG, "a"),
        );
        await waitFor("cloud reopened", () => serverUp(CLOUD_PORT), 60000);
        const settled = async (n: number) =>
          (
            await dbQuery(
              LAN_DB,
              `SELECT FROM sales s JOIN sync_outbox o ON o.kind='sale' AND o.local_id=s.id
              WHERE s.idempotency_key=ANY($1) AND s.synced_at IS NOT NULL AND o.state='acknowledged'`,
              [keys],
            )
          ).rowCount === n;
        await waitFor("both recovered sales confirmed", () => settled(2));
        assert.equal((await post(fresh)).status, 201);
        await waitFor("new checkout acknowledged", () => settled(3));
        const now = performance.now();
        const ledger = async (db: string) =>
          (
            await dbQuery(
              db,
              `SELECT s.idempotency_key AS key,r.digest,r.origin_uuid,r.store_invoice,
              p.payment_method,p.amount::float8 AS paid,i.quantity::float8 AS units FROM sales s
              JOIN accepted_receipts r ON r.sale_id=s.id JOIN sale_payments p ON p.sale_id=s.id
              JOIN sale_items i ON i.sale_id=s.id WHERE s.idempotency_key=ANY($1) ORDER BY s.idempotency_key`,
              [keys],
            )
          ).rows;
        const local = await ledger(LAN_DB);
        assert.deepEqual(
          local.map((r) => r.key),
          [...keys].sort(),
        );
        assert.ok(local.every((r) => r.payment_method === "cash" && r.paid === 100 && r.units === 1));
        assert.deepEqual(await ledger(CLOUD_DB), local);
        assert.equal(
          (
            await dbQuery(
              CLOUD_DB,
              "SELECT FROM sync_inbox WHERE event_id=$1 AND entity_id=$2 AND kind='sale'",
              [receipt.event_id, receipt.sync_uuid],
            )
          ).rowCount,
          1,
        );
        for (const db of [CLOUD_DB, LAN_DB]) assert.equal(await stock(db), initial - 3);
        const shopMs = Math.ceil(now - start),
          cloudMs = Math.ceil(now - cloudInterrupted);
        console.log(
          "CHECKOUT_REOPEN",
          JSON.stringify({ shopMs, cloudMs, retries: retries.length, confirmed: local.length, units: 3 }),
        );
        assert.ok(shopMs <= 30 * 60000 && cloudMs <= 60 * 60000);
      },
    );
    return;
  }

  if (linkRequested) {
    if (process.env.EZPOS_CATALOG_DRILL === "1")
      it("S12 resumes a partial catalog while a serial is sold and a product changes", async () => {
        assert.ok(link);
        const relay = link;
        const code = "S12-ONE";
        const created = await cloudApi("POST", "/api/product", {
          name: "S12 original",
          categoryId: null,
          brandId: null,
          unitId,
          description: "",
          productType: "physical",
          hasVariants: false,
          trackingType: "serial",
          supplierId: null,
          status: "active",
          imageUrl: null,
          imageFile: null,
          source: "opening",
          variants: [
            {
              sku: "",
              barcode: null,
              sellingPrice: 100,
              alertQuantity: 0,
              isDefault: true,
              status: "active",
              imageUrl: null,
              imageFile: null,
              batchNumber: "",
              purchasePrice: 40,
              // Leave a second unit available so the resale check reaches
              // serial validation instead of failing on aggregate stock.
              quantity: 2,
              serialNumbers: [{ serial: code }, { serial: "S12-OTHER" }],
              expiryDate: null,
            },
          ],
        });
        assert.equal(created.status, 201, JSON.stringify(created.json));
        const product = created.json.data.productId;
        const variant = (
          await dbQuery(CLOUD_DB, "SELECT id FROM product_variants WHERE business_id=$1 AND product_id=$2", [
            businessId,
            product,
          ])
        ).rows[0].id;
        await waitFor(
          "initial product",
          async () => !!(await dbQuery(LAN_DB, "SELECT FROM product_variants WHERE id=$1", [variant])).rowCount,
        );
        // Simulate an older installation retaining a restricted serial. Only
        // the cloud may sell it. A catalog pull must never grant it locally.
        await dbQuery(
          LAN_DB,
          `INSERT INTO serial_numbers(business_id,location_id,variant_id,serial_number,status)
                  VALUES($1,$2,$3,$4,'quarantined')`,
          [businessId, locationId, variant, code],
        );
        const snapshot = async () =>
          (
            await dbQuery(
              LAN_DB,
              `SELECT p.name, s.status,
                  (SELECT count(*)::int FROM variant_barcode_aliases WHERE variant_id=$1) aliases
                  FROM serial_numbers s JOIN product_variants v ON v.id=s.variant_id
                  JOIN products p ON p.id=v.product_id WHERE s.variant_id=$1 AND s.serial_number=$2`,
              [variant, code],
            )
          ).rows;
        relay.interruptSecondPage();
        await dbQuery(
          CLOUD_DB,
          `INSERT INTO variant_barcode_aliases(business_id,variant_id,barcode)
                  SELECT $1,$2,'S12-'||n FROM generate_series(1,205)n`,
          [businessId, variant],
        );
        await waitFor("second catalog page withheld", async () => relay.interrupted(), 30000);
        const before = relay.pageRequests();
        assert.equal(before.at(-1), 1);
        const stage = await dbQuery(
          LAN_DB,
          `SELECT p.page, p.revision>r.revision AS ahead
                  FROM stock_pages p JOIN store_revision r USING(business_id,location_id)
                  WHERE p.business_id=$1 AND p.location_id=$2`,
          [businessId, locationId],
        );
        assert.deepEqual(stage.rows, [{ page: 0, ahead: true }]);
        assert.deepEqual(await snapshot(), [{ name: "S12 original", status: "quarantined", aliases: 0 }]);
        await dbQuery(CLOUD_DB, "UPDATE products SET name='S12 revised' WHERE id=$1", [product]);
        await dbQuery(
          CLOUD_DB,
          "DELETE FROM variant_barcode_aliases WHERE variant_id=$1 AND barcode='S12-205'",
          [variant],
        );
        const sale = {
          saleDate: new Date().toISOString(),
          customerId: null,
          discount: null,
          vatPercent: 0,
          idempotencyKey: crypto.randomUUID(),
          payments: [{ method: "cash", amount: 100, tendered: 100 }],
          items: [{ variantId: variant, quantity: 1, unitPrice: 100, discount: null, serialNumbers: [code] }],
        };
        const paid = await cloudApi("POST", "/api/sales", sale);
        assert.equal(paid.status, 201, JSON.stringify(paid.json));
        stopServer(lanProc);
        lanProc = null;
        await waitFor("interrupted catalog worker stopped", async () => !(await serverUp(LAN_PORT)), 15000);
        relay.reconnect();
        lanProc = spawnServer(lanEnv, openSync(LAN_LOG, "a"), true);
        await ready();
        await waitFor(
          "serial sale and late edit",
          async () => {
            const [row] = await snapshot();
            return row?.status === "sold" && row.name === "S12 revised" && row.aliases === 204;
          },
          45000,
        );
        assert.equal(relay.pageRequests()[before.length], 1, "restart must request the missing page");
        const duplicate = await cloudApi("POST", "/api/sales", {
          ...sale,
          idempotencyKey: crypto.randomUUID(),
        });
        assert.equal(duplicate.status, 409, "Serial resale: " + duplicate.json?.message);
        assert.match(duplicate.json.message, /serial.*not available/i);
        const ledger = await dbQuery(
          CLOUD_DB,
          `SELECT n.status, i.quantity::float8 units, p.amount::float8 paid,
                  s.quantity::float8 remaining FROM serial_numbers n JOIN sale_items i ON i.id=n.sale_item_id
                  JOIN sale_payments p ON p.sale_id=i.sale_id JOIN inventory_stock s
                    ON s.variant_id=n.variant_id AND s.location_id=n.location_id AND s.business_id=n.business_id
                  WHERE n.variant_id=$1 AND n.serial_number=$2`,
          [variant, code],
        );
        assert.deepEqual(ledger.rows, [{ status: "sold", units: 1, paid: 100, remaining: 1 }]);
        const available = await dbQuery(CLOUD_DB,
          "SELECT serial_number FROM serial_numbers WHERE variant_id=$1 AND status='in_stock'", [variant]);
        assert.deepEqual(available.rows, [{ serial_number: "S12-OTHER" }]);
        console.log("CATALOG_RESTART", JSON.stringify({ resumedPage: 1, aliases: 204, sold: 1, remaining: 1 }));
      });

    it("network partition: an unacknowledged sale survives worker loss and reconnects once", async () => {
      assert.ok(link);
      const relay = link;
      const { lan, lanToken } = stage5;
      const keys = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      const sell = async (index: number) => {
        const result = await lan(
          "POST",
          "/api/sales",
          {
            saleDate: new Date().toISOString(),
            customerId: null,
            discount: null,
            vatPercent: 0,
            payments: [{ method: "cash", amount: 100, tendered: 100 }],
            idempotencyKey: keys[index],
            items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
          },
          lanToken,
        );
        assert.equal(result.status, 201, JSON.stringify(result.json?.message));
      };
      const local = async () =>
        (
          await dbQuery(
            LAN_DB,
            `SELECT s.idempotency_key AS key,
          s.synced_at IS NOT NULL AS synced, o.event_id, o.state, o.receipt, o.lease_until
          FROM sales s JOIN sync_outbox o ON o.local_id=s.id AND o.kind='sale'
          WHERE s.idempotency_key=ANY($1) ORDER BY s.id`,
            [keys],
          )
        ).rows;
      const remote = async () =>
        (
          await dbQuery(
            CLOUD_DB,
            `SELECT s.idempotency_key AS key,
          i.event_id,i.receipt,i.applied_at FROM sales s JOIN sync_inbox i
          ON i.kind='sale' AND i.business_id=s.business_id AND (i.receipt->>'remoteId')::int=s.id
          WHERE s.idempotency_key=ANY($1) ORDER BY s.idempotency_key`,
            [keys],
          )
        ).rows;
      const quantity = async (db: string) =>
        Number(
          (
            await dbQuery(
              db,
              "SELECT quantity FROM inventory_stock WHERE business_id=$1 AND variant_id=$2",
              [businessId, variantId],
            )
          ).rows[0].quantity,
        );
      const stock = await quantity(CLOUD_DB);
      assert.equal(await quantity(LAN_DB), stock);
      relay.arm();
      await sell(0);
      await waitFor("cloud committed but shop has no reply", async () => relay.heldAt() > 0, 15000, 50);
      const original = await remote();
      const inflight = await local();
      assert.equal(original.length, 1);
      assert.equal(original[0].key, keys[0]);
      assert.equal(inflight[0].event_id, original[0].event_id);
      assert.equal(inflight[0].state, "sending");
      assert.equal(inflight[0].synced, false);
      assert.equal(inflight[0].receipt, null);
      assert.ok(inflight[0].lease_until.getTime() > Date.now());
      const down = performance.now();
      stopServer(lanProc);
      lanProc = null;
      await waitFor("shop offline", async () => !(await serverUp(LAN_PORT)), 15000);
      assert.ok(await serverUp(CLOUD_PORT));
      lanProc = spawnServer(lanEnv, openSync(LAN_LOG, "a"), true);
      await ready();
      await waitFor("shop attempting sync on the broken link", async () => relay.blocked() > 0, 15000);
      await sell(1);
      const reopened = performance.now();
      const pending = await local();
      assert.deepEqual(
        pending.map((s) => s.key),
        keys.slice(0, 2),
      );
      assert.ok(pending.every((s) => !s.synced && !s.receipt));
      assert.equal(pending[0].event_id, original[0].event_id);
      assert.deepEqual(await remote(), original);
      assert.equal(await quantity(LAN_DB), stock - 2);
      assert.equal(await quantity(CLOUD_DB), stock - 1);
      console.log(
        "LINK_PENDING",
        JSON.stringify({
          pending: pending.length,
          cloud: original.length,
          blocked: relay.blocked(),
          shopMs: Math.ceil(reopened - down),
        }),
      );

      // Let the production clock expire the old lease. Never rewrite queue timestamps.
      const connected = performance.now();
      relay.throttleOnce();
      relay.reconnect();
      const delivered = async (n: number) => {
        const rows = await local();
        return rows.length === n && rows.every((r) => r.synced && r.state === "acknowledged");
      };
      await waitFor("shop backlog and lost reply reconciled", () => delivered(2), 210000);
      const drained = performance.now();
      const retry = relay.retryWindow();
      assert.ok(retry.waitedMs >= retry.requiredMs, "The terminal retried before Retry-After");
      console.log("LINK_THROTTLE", JSON.stringify(retry));
      await sell(2);
      await waitFor("fresh checkout after network recovery", () => delivered(3));
      const finished = performance.now();
      const receipts = await remote();
      assert.equal(receipts.length, 3);
      assert.deepEqual(
        receipts.find((r) => r.key === keys[0]),
        original[0],
      );
      for (const row of await local()) {
        const cloud = receipts.find((r) => r.key === row.key);
        assert.equal(row.event_id, cloud.event_id);
        assert.deepEqual(row.receipt, cloud.receipt);
      }
      const ledger = async (db: string) =>
        (
          await dbQuery(
            db,
            `SELECT s.idempotency_key AS key,
          r.origin_uuid,r.digest, p.payment_method,p.amount::int AS paid, i.quantity::int AS units
          FROM sales s JOIN accepted_receipts r ON r.sale_id=s.id
          JOIN sale_payments p ON p.sale_id=s.id JOIN sale_items i ON i.sale_id=s.id
          WHERE s.idempotency_key=ANY($1) ORDER BY s.idempotency_key`,
            [keys],
          )
        ).rows;
      const proof = await ledger(LAN_DB);
      assert.deepEqual(
        proof.map((r) => r.key),
        [...keys].sort(),
      );
      assert.ok(proof.every((r) => r.payment_method === "cash" && r.paid === 100 && r.units === 1));
      assert.deepEqual(await ledger(CLOUD_DB), proof);
      for (const db of [LAN_DB, CLOUD_DB]) assert.equal(await quantity(db), stock - 3);
      console.log(
        "LINK_RECOVERED",
        JSON.stringify({
          drainMs: Math.ceil(drained - connected),
          totalMs: Math.ceil(finished - relay.heldAt()),
          confirmed: proof.length,
          pending: 0,
          units: 3,
        }),
      );
      assert.ok(finished - down <= 30 * 60000);
    });
    // This fixture spends its own stock and replaces the remaining topology scenarios.
    return;
  }

  it("internet recovery: a burst of LAN sales made while the cloud is down all arrive, once each", async () => {
    const { lan, lanToken } = stage5;
    if(pitr)cloudInterrupted=performance.now();
    stopServer(cloudProc);
    cloudProc = null;
    await waitFor("cloud port actually down", async () => {
      try {
        await fetch(`http://127.0.0.1:${CLOUD_PORT}/api/auth/me`);
        return false;
      } catch {
        return true;
      }
    }, 15_000);

    assert.equal((await lan("POST", "/api/terminals", { name: "Offline admin" }, lanToken)).status, 403);
    // Reserve an overlapping local number, well above the imported customer IDs.
    await dbQuery(LAN_DB,"SELECT setval(pg_get_serial_sequence('customers','id'),49999,true)");
    const buyer=await lan("POST","/api/customers",{name:"Offline buyer",phone:"1722012347"},lanToken);
    assert.equal(buyer.status,201);
    // Both databases independently allocate the next serial while disconnected.
    const native=(await dbQuery(CLOUD_DB,`INSERT INTO customers(business_id,name,phone) VALUES($1,'Cloud buyer','1722012348')
      RETURNING id,client_uuid`,[businessId])).rows[0];
    const keys = [`stage5-burst-1-${Date.now()}`, `stage5-burst-2-${Date.now()}`];
    for (const [i, key] of keys.entries()) {
      const sale = await lan("POST", "/api/sales", {
        saleDate: new Date().toISOString(),
        customerId: i===0 ? buyer.json.id : null,
        payments: [{ method: "cash", amount: i===0 ? 100 : 200, tendered: 250 }],
        discount: null,
        vatPercent: 0,
        idempotencyKey: key,
        items: [{ variantId, quantity: 1, unitPrice: 100, discount: null },
          ...(i===1 ? [{variantId:overrideVariantId,quantity:1,unitPrice:100,discount:null}] : [])],
      }, lanToken);
      assert.equal(sale.status, 201, `LAN keeps selling while the internet is down (${i + 1})`);
    }

    const missingParent=(await dbQuery(LAN_DB,"SELECT sync_uuid FROM sales WHERE idempotency_key=$1",[keys[0]])).rows[0];
    const request={id:crypto.randomUUID(),origin:missingParent.sync_uuid,kind:"exchange",reason:"wrong_item"};
    const intake=await lan("POST","/api/sync/cases",request,lanToken);
    assert.equal(intake.status,202,JSON.stringify(intake.json));
    assert.equal((await lan("POST","/api/sync/cases",request,lanToken)).status,202);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM store_cases WHERE id=$1",[request.id])).rowCount,0);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM workday_delivery WHERE item=$1",[request.id])).rowCount,0);
    const blocked=(await dbQuery(LAN_DB,`SELECT o.state,o.dependency FROM sync_outbox o JOIN sales s ON s.id=o.local_id
      WHERE o.kind='sale' AND s.idempotency_key=$1`,[keys[0]])).rows[0];
    assert.equal(blocked.state,"waiting");
    assert.ok(blocked.dependency);
    await dbQuery(LAN_DB,"UPDATE sync_outbox SET next_attempt=now()+interval '1 hour' WHERE event_id=$1",[blocked.dependency]);
    const status=async()=> (await lan("GET","/api/sync/status",undefined,lanToken)).json.data;
    const beforePush=(await status()).streams.find((s:{stream:string})=>s.stream==="push").lastPushAt;

    if(pitr){
      shopInterrupted=performance.now();
      stopServer(lanProc);
      lanProc=null;
      await waitFor("both original applications stopped",async()=>!await serverUp(LAN_PORT)&&!await serverUp(CLOUD_PORT));
      await admin.end();
      await pitr.restore();
      admin=await adminClient();
      await admin.connect();
      lanProc=spawnServer(lanEnv,openSync(LAN_LOG,"a"),true);
      await ready();
    }
    // Change both price and applicable tax before the upload can reach cloud.
    await dbQuery(CLOUD_DB,`WITH v AS (UPDATE product_variants SET selling_price=125 WHERE id=$1 RETURNING product_id),
      t AS (INSERT INTO tax_rates(business_id,name,rate,is_inclusive,is_active) VALUES($2,'After checkout',10,false,true) RETURNING id)
      INSERT INTO product_taxes(product_id,tax_rate_id) SELECT v.product_id,t.id FROM v,t`,[overrideVariantId,businessId]);
    const open=await lan("GET","/api/sales/receipts/daily",undefined,lanToken);
    // "Internet back": restart the cloud.
    const cloudLog2 = openSync(CLOUD_LOG, "a");
    cloudProc = spawnServer({
      ...process.env,
      PORT: String(CLOUD_PORT),
      DATABASE_URL: CLOUD_URL,
      AUTH_JWT_SECRET: JWT,
      JOBS_ENABLED: "false",
      AUTH_RATE_LIMIT_MAX: "10000",
      EZPOS_SYNC_ENABLED: "false",
      EZPOS_ENROLLMENT_ENABLED: "true",
    }, cloudLog2);
    await waitFor("cloud back up", () => serverUp(CLOUD_PORT), 60_000);
    assert.equal(open.status,200,JSON.stringify(open.json));
    const pending=open.json.data.groups.filter((g:any)=>g.delivery_state==="pending");
    assert.equal(pending.reduce((n:number,g:any)=>n+g.receipts,0),2);
    assert.equal(pending.reduce((n:number,g:any)=>n+g.total,0),300);
    assert.equal(pending.reduce((n:number,g:any)=>n+g.change,0),200);
    await waitFor("unrelated sale confirmed while customer waits",async()=>!!(await dbQuery(LAN_DB,
      "SELECT FROM sales WHERE idempotency_key=$1 AND synced_at IS NOT NULL",[keys[1]])).rowCount);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM sales WHERE idempotency_key=$1",[keys[0]])).rowCount,0);
    const queued=await status();
    assert.equal(queued.delivery.waiting,1);
    assert.equal(queued.delivery.customers,1);
    assert.ok(queued.delivery.oldestAgeSeconds>=0 && queued.delivery.queueReason);
    assert.equal(queued.streams.find((s:{stream:string})=>s.stream==="push").lastPushAt,beforePush);
    await dbQuery(LAN_DB,"UPDATE sync_outbox SET next_attempt=now() WHERE event_id=$1",[blocked.dependency]);
    await waitFor("both burst sales replicated", async () => {
      const { rows } = await dbQuery(CLOUD_DB, 
        `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND idempotency_key = ANY($2) AND channel = 'offline'`,
        [businessId, keys],
      );
      return rows[0].n === 2;
    });
    const stock = await dbQuery(CLOUD_DB, 
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variantId, businessId],
    );
    assert.equal(Number(stock.rows[0].quantity), 5, "cloud stock 7 − 2 burst units");
    await waitFor("request follows its confirmed parent",async()=>!!(await dbQuery(CLOUD_DB,
      "SELECT FROM store_cases c JOIN accepted_receipts a ON a.origin_uuid=c.origin AND a.digest=c.digest WHERE c.id=$1",[request.id])).rowCount);
    const decline=await cloudApi("POST","/api/sync/cases/resolve",{id:request.id,outcome:"declined",activity:null},{"X-Location-Id":String(locationId)});
    assert.equal(decline.status,200,JSON.stringify(decline.json));
    await waitFor("decision returns to disconnected branch",async()=>!!(await dbQuery(LAN_DB,
      "SELECT FROM case_decisions WHERE case_id=$1 AND outcome='declined'",[request.id])).rowCount);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM sales WHERE exchange_of_sale_id IS NOT NULL")).rowCount,0);
    const facts=async (db:string)=>(await dbQuery(db,`SELECT r.digest,r.facts,r.origin_uuid,r.counter_id,r.cashier_id,r.store_invoice
      FROM accepted_receipts r JOIN sales s ON s.id=r.sale_id WHERE s.idempotency_key=$1`,[keys[1]])).rows[0];
    const original=await facts(LAN_DB);
    assert.equal(original.facts.change,50);
    assert.equal(original.facts.total,200);
    assert.equal(original.facts.vat,0);
    assert.deepEqual(await facts(CLOUD_DB),original);
    assert.equal(Number((await dbQuery(CLOUD_DB,"SELECT selling_price FROM product_variants WHERE id=$1",[overrideVariantId])).rows[0].selling_price),125);
    const mapped=(await dbQuery(CLOUD_DB,`SELECT c.id,c.client_uuid FROM customers c JOIN sales s ON s.customer_id=c.id
      WHERE s.idempotency_key=$1`,[keys[0]])).rows[0];
    assert.equal(mapped.client_uuid,buyer.json.clientUuid);
    assert.notEqual(mapped.id,native.id);
    await waitFor("native customer imported by UUID",async ()=>
      (await dbQuery(LAN_DB,"SELECT id FROM customers WHERE client_uuid=$1",[native.client_uuid])).rows.length===1);
    const buyers=await dbQuery(LAN_DB,"SELECT name FROM customers WHERE client_uuid=ANY($1::uuid[]) ORDER BY name",
      [[native.client_uuid,buyer.json.clientUuid]]);
    assert.deepEqual(buyers.rows,[{name:"Cloud buyer"},{name:"Offline buyer"}]);
  });

  it("local server failure: committed sales survive a LAN restart and still sync", async () => {
    const { lan, lanToken } = stage5;
    // A second real runtime cannot acquire the worker slot on the same database.
    execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",`
      import {startRuntime} from "./src/store/runtime.ts";
      import assert from "node:assert/strict";
      await assert.rejects(startRuntime(), /already has a running store server/);
      process.exit(0);
    `],{cwd:BACKEND_DIR,env:lanEnv,stdio:"pipe",timeout:30000});
    const key = `stage5-restart-${Date.now()}`;
    const sale = await lan("POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: 100, tendered: 100 }],
      discount: null,
      vatPercent: 0,
      idempotencyKey: key,
      items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    }, lanToken);
    assert.equal(sale.status, 201);

    if(pitr){
      await waitFor("fresh post-recovery sale confirmed",async()=>
        (await dbQuery(CLOUD_DB,"SELECT FROM sales WHERE idempotency_key=$1",[key])).rowCount===1 &&
        (await dbQuery(LAN_DB,"SELECT FROM sales WHERE idempotency_key=$1 AND synced_at IS NOT NULL",[key])).rowCount===1);
      const now=performance.now();
      const shopMs=Math.ceil(now-shopInterrupted),cloudMs=Math.ceil(now-cloudInterrupted);
      console.log(pitr.streaming?"STANDBY_REOPEN":"PITR_REOPEN",JSON.stringify({shopMs,cloudMs}));
      assert.ok(shopMs<=30*60000 && cloudMs<=60*60000);
      return;
    }
    // Kill the LAN server BEFORE its agent can push this sale.
    stopServer(lanProc);
    lanProc = null;
    await new Promise((resolve) => setTimeout(resolve, 800));

    // Restart with the same configuration — the sale was already committed
    // locally, so nothing can be lost.
    const lanLog2 = openSync(LAN_LOG, "a");
    lanProc = spawnServer(lanEnv, lanLog2, true);
    await ready();
    await waitFor("post-restart sale replicated", async () => {
      const { rows } = await dbQuery(CLOUD_DB, 
        `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND idempotency_key = $2 AND channel = 'offline'`,
        [businessId, key],
      );
      return rows[0].n === 1;
    });
  });

  it("terminal replacement: revocation is immediate and the new agent takes over", async () => {
    const { lan } = stage5;
    await waitFor("outstanding receipts reconciled", async () => !(await dbQuery(LAN_DB,
      "SELECT id FROM sales WHERE synced_at IS NULL AND status='completed'", [])).rows.length);
    assert.equal((await cloudApi("POST", "/api/devices/issue", { kind: "replace", confirmed: true })).status, 409);
    stopServer(lanProc);
    lanProc = null;
    await new Promise(resolve => setTimeout(resolve, 1000));
    const revoked = await cloudApi("POST", "/api/devices/revoke", { kind: "server", terminalId: agentTerminalId });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
    const replacement = await cloudApi("POST", "/api/devices/issue", { kind: "replace", confirmed: true });
    assert.equal(replacement.status, 200, JSON.stringify(replacement.json));
    await enroll(replacement.json.data.code);
    assert.equal((await cloudApi("GET", "/api/devices")).json.data.server.generation, 3);
    const lanLog3 = openSync(LAN_LOG, "a");
    lanProc = spawnServer(lanEnv, lanLog3, true);
    await ready();

    // Pushes resume: ring one more sale and wait for it on the cloud.
    const key = `stage5-replacement-${Date.now()}`;
    const sale = await lan("POST", "/api/sales", {
      saleDate: new Date().toISOString(),
      customerId: null,
      payments: [{ method: "cash", amount: 100, tendered: 100 }],
      discount: null,
      vatPercent: 0,
      idempotencyKey: key,
      items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    }, (stage5).lanToken);
    assert.equal(sale.status, 201);
    await waitFor("replacement-agent push lands", async () => {
      const { rows } = await dbQuery(CLOUD_DB, 
        `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND idempotency_key = $2 AND channel = 'offline'`,
        [businessId, key],
      );
      return rows[0].n === 1;
    });
  });

  it("LAN→offline→LAN→cloud: offline ops (allocations, conflicts) chain through to the cloud", async () => {
    const { lan, lanToken } = stage5;
    // Reuse the verified browser station across restart and shift boundaries.
    const held=await lan("POST","/api/offline/allocations",{variantIds:[variantId]},
      {Authorization:`Bearer ${lanToken}`,"X-Terminal-Id":String(lanTerminalId)});
    assert.equal(held.status,200,JSON.stringify(held.json));
    assert.equal(held.json.data[0].storeHeld,true);
    assert.equal(held.json.data[0].remainingQty,3);
    // An offline-recorded sale op replays through the LAN's offline surface.
    const key = `stage5-offline-${Date.now()}`;
    const op = {
      opId: key,
      type: "sale.create",
      payload: {
        sale: {
          browserQuote:{total:200,subtotal:200,vat:0,lines:[{variantId,quantity:2,unitPrice:100}]},
          saleDate: new Date().toISOString(),
          customerId: null,
          payments: [{ method: "cash", amount: 200, tendered: 200 }],
          discount: null,
          vatPercent: 0,
          idempotencyKey: key,
          items: [{ variantId, quantity: 2, unitPrice: 100, discount: null }],
        },
      },
    };
    const sync = await lan(
      "POST",
      "/api/offline/sync",
      { ops: [op] },
      { Authorization: `Bearer ${stage5.lanToken!}`, "X-Terminal-Id": String(lanTerminalId) },
    );
    assert.equal(sync.status, 200);
    assert.equal(sync.json.data.results[0].status, "applied", JSON.stringify(sync.json));

    // Simulate a lost reply by sending the unchanged operation again.
    const resend = async (body: unknown) => (await lan("POST", "/api/offline/sync", {ops:[body]},
      {Authorization:`Bearer ${lanToken}`, "X-Terminal-Id":String(lanTerminalId)})).json.data.results[0];
    const replay = await resend(op);
    assert.equal(replay.saleId, sync.json.data.results[0].saleId);
    assert.equal(replay.invoiceNumber, sync.json.data.results[0].invoiceNumber);
    const changed = structuredClone(op);
    changed.payload.sale.payments[0]!.amount = 10;
    assert.equal((await resend(changed)).status, "failed");

    // The LAN sale (channel offline) reaches the CLOUD through the agent.
    await waitFor("offline-op sale reaches cloud", async () => {
      const { rows } = await dbQuery(CLOUD_DB, 
        `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND idempotency_key = $2 AND channel = 'offline'`,
        [businessId, key],
      );
      return rows[0].n === 1;
    });
    const stock = await dbQuery(CLOUD_DB, 
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variantId, businessId],
    );
    // 10 − 3 (LAN sale) − 2 (burst) − 1 (restart) − 1 (replacement)
    //     − 2 (offline op) = 1 — every unit deducted exactly once.
    assert.equal(Number(stock.rows[0].quantity), 1, "cloud stock fully consistent across all modes");
    const receipt = async (database: string) => {
      const rows = (await dbQuery(database, `SELECT a.origin_uuid, a.digest, a.store_invoice,
        a.cloud_invoice, s.id, (SELECT count(*)::int FROM sale_payments WHERE sale_id=s.id) AS payments,
        (SELECT sum(amount)::int FROM sale_payments WHERE sale_id=s.id) AS paid
        FROM accepted_receipts a JOIN sales s ON s.id=a.sale_id AND s.business_id=a.business_id
        WHERE a.business_id=$1 AND a.browser_key=$2 AND s.idempotency_key=$2`, [businessId,key])).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].paid, 200);
      assert.equal(rows[0].payments, 1);
      return rows[0];
    };
    const shop = await receipt(LAN_DB);
    const cloud = await receipt(CLOUD_DB);
    assert.equal(shop.origin_uuid, cloud.origin_uuid);
    assert.equal(shop.digest, cloud.digest);
    assert.equal(cloud.store_invoice, replay.invoiceNumber);
    assert.ok(cloud.cloud_invoice);
    await waitFor("same operation mapped to the cloud sale", async () => (await dbQuery(LAN_DB,
      "SELECT 1 FROM sync_id_map WHERE business_id=$1 AND kind='sale' AND local_id=$2 AND remote_id=$3",
      [businessId,shop.id,cloud.id])).rows.length === 1);
  });

  it("links the provisional reference, original UUID and both invoices without opening a drawer",async()=>{
    const {lan,lanToken}=stage5;
    const row=(await dbQuery(LAN_DB,`SELECT * FROM receipt_status WHERE browser_key IS NOT NULL LIMIT 1`)).rows[0];
    assert.ok(row.provisional);
    await waitFor("receipt acknowledgement",async()=>!!(await dbQuery(LAN_DB,
      "SELECT 1 FROM receipt_status WHERE origin_uuid=$1 AND delivery_state='confirmed'",[row.origin_uuid])).rows.length);
    const reference=(await dbQuery(LAN_DB,"SELECT confirmed_invoice FROM receipt_status WHERE origin_uuid=$1",[row.origin_uuid])).rows[0].confirmed_invoice;
    const drawerCount=async()=>Number((await dbQuery(LAN_DB,"SELECT count(*) AS n FROM hardware_commands")).rows[0].n);
    const before=await drawerCount();
    const inspect={reference:row.provisional,request:crypto.randomUUID(),decision:"inspect"};
    for(const result of [await lan("POST","/api/sync/recovery",inspect,lanToken),await cloudApi("POST","/api/sync/recovery",inspect)]){
      assert.equal(result.status,200,JSON.stringify(result.json));
      assert.equal(result.json.data.invoice,reference);
      assert.equal(result.json.data.delivery,"confirmed");
      assert.ok(!("facts" in result.json.data));
    }
    for(const key of [row.provisional,row.browser_key,row.origin_uuid,row.store_invoice,reference]){
      const path="/api/sales/receipts/lookup?reference="+encodeURIComponent(key);
      for(const response of [await lan("GET",path,undefined,lanToken),await cloudApi("GET",path)]){
        assert.equal(response.status,200,JSON.stringify(response.json));
        const match=response.json.data.find((r:any)=>r.origin_uuid===row.origin_uuid);
        assert.equal(match.digest,row.digest);
        assert.equal(match.confirmed_invoice,reference);
        assert.equal(match.delivery_state,"confirmed");
      }
    }
    assert.equal((await lan("GET","/api/sales/"+row.sale_id+"/receipt",undefined,lanToken)).status,200);
    assert.equal(await drawerCount(),before);
    const lanDaily=await lan("GET","/api/sales/receipts/daily",undefined,lanToken);
    const cloudDaily=await cloudApi("GET","/api/sales/receipts/daily");
    assert.equal(cloudDaily.status,200,JSON.stringify(cloudDaily.json));
    assert.deepEqual(lanDaily.json.data,cloudDaily.json.data);
    assert.ok(lanDaily.json.data.groups.every((g:any)=>g.delivery_state==="confirmed" && g.difference===0));
  });

  it("database recovery: a restored LAN re-pushes already-synced sales with ZERO duplicates", async () => {
    // Lose the latest generation's acknowledgements and all sale markers.
    // Older generations are repaired from their retained local receipts.
    assert.equal(Number((await dbQuery(LAN_DB,"SELECT consumed_qty FROM offline_allocations WHERE variant_id=$1 AND terminal_id=$2",
      [variantId,lanTerminalId])).rows[0].consumed_qty),2);
    const stockBefore = await dbQuery(
      CLOUD_DB,
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variantId, businessId],
    );
    await dbQuery(LAN_DB, `UPDATE sync_outbox SET receipt=NULL,settled_at=NULL,state='sending',
      lease_token=gen_random_uuid(),lease_until=now()-interval '1 minute',next_attempt=now()
      WHERE generation=(SELECT generation FROM store_runtime) AND kind='sale'`,[]);
    await dbQuery(LAN_DB, `UPDATE sales SET synced_at = NULL WHERE business_id = $1`, [businessId]);
    const before = await dbQuery(
      CLOUD_DB,
      `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND channel = 'offline'`,
      [businessId],
    );
    // Wait for the storm to settle: every LAN sale re-synced.
    await waitFor("restore re-push settled", async () => {
      const { rows } = await dbQuery(
        LAN_DB,
        `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND synced_at IS NULL`,
        [businessId],
      );
      return rows[0].n === 0;
    });
    const after = await dbQuery(
      CLOUD_DB,
      `SELECT count(*)::int AS n FROM sales WHERE business_id = $1 AND channel = 'offline'`,
      [businessId],
    );
    assert.equal(after.rows[0].n, before.rows[0].n, "restore re-push created ZERO duplicate replicas");
    const stock = await dbQuery(
      CLOUD_DB,
      `SELECT quantity FROM inventory_stock WHERE variant_id = $1 AND business_id = $2`,
      [variantId, businessId],
    );
    assert.equal(
      Number(stock.rows[0].quantity),
      Number(stockBefore.rows[0].quantity),
      "cloud stock untouched by the replay storm",
    );
  });

  it("rejects spending beyond the remaining allocation without changing stock", async () => {
    const { lan, lanToken } = stage5;
    const result = await lan("POST", "/api/sales", {
      saleDate: new Date().toISOString(), customerId: null,
      payments: [{ method: "cash", amount: 200, tendered: 200 }],
      discount: null, vatPercent: 0, idempotencyKey: "over-budget-guard",
      items: [{ variantId, quantity: 2, unitPrice: 100, discount: null }],
    }, lanToken);
    assert.equal(result.status, 409, JSON.stringify(result.json));
    for (const name of [LAN_DB, CLOUD_DB]) {
      const stock = await dbQuery(name,"SELECT remaining FROM store_budget WHERE variant_id=$1",[variantId]);
      assert.equal(Number(stock.rows[0].remaining), 1);
    }
  });

  it("publishes late commits, multi-page aliases, schedule targets, changes and removals",async()=>{
    const {Client}=await import("pg");
    const late=new Client({connectionString:CLOUD_URL});
    await late.connect();
    try {
      const removed=(await dbQuery(CLOUD_DB,"INSERT INTO products(name,status,business_id) VALUES('p4 remove','active',$1) RETURNING id",[businessId])).rows[0].id;
      await dbQuery(CLOUD_DB,`WITH u AS (INSERT INTO units(business_id,name,abbreviation) VALUES($1,'p4 unit','p4') RETURNING id)
        INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor)
        SELECT $1,v.product_id,v.id,u.id,3 FROM product_variants v CROSS JOIN u WHERE v.id=$2`,[businessId,variantId]);
      await late.query("BEGIN");
      await late.query("INSERT INTO brands(business_id,name) VALUES($1,'p4 late')",[businessId]);
      await dbQuery(CLOUD_DB,`INSERT INTO price_schedules(business_id,starts_at,timezone,reason,targets)
        VALUES($1,now()+interval '5 days','Asia/Dhaka','test p4',jsonb_build_array(jsonb_build_object('variantId',$2::int,'price',55)))`,
        [businessId,variantId]);
      await dbQuery(CLOUD_DB,`INSERT INTO variant_barcode_aliases(business_id,variant_id,barcode)
        SELECT $1,$2,'p4-'||n FROM generate_series(1,205)n`,[businessId,variantId]);
      const count=async()=>Number((await dbQuery(LAN_DB,"SELECT count(*) AS n FROM variant_barcode_aliases WHERE barcode LIKE 'p4-%'")).rows[0].n);
      await waitFor("all pages",async()=>await count()===205);
      assert.equal((await dbQuery(LAN_DB,"SELECT targets FROM price_schedules WHERE reason='test p4'")).rows[0].targets[0].variantId,variantId);
      assert.equal((await dbQuery(LAN_DB,"SELECT id FROM brands WHERE name='p4 late'")).rows.length,0);
      assert.equal((await dbQuery(LAN_DB,"SELECT status FROM products WHERE id=$1",[removed])).rows[0].status,"active");
      assert.equal(Number((await dbQuery(LAN_DB,"SELECT conversion_factor FROM product_unit_conversions WHERE variant_id=$1",[variantId])).rows[0].conversion_factor),3);
      await dbQuery(CLOUD_DB,"DELETE FROM products WHERE id=$1",[removed]);
      await dbQuery(CLOUD_DB,"DELETE FROM variant_barcode_aliases WHERE barcode LIKE 'p4-%'");
      await dbQuery(CLOUD_DB,"UPDATE products SET status='inactive' WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)",[overrideVariantId]);
      await late.query("COMMIT");
      await waitFor("late commit",async()=>!!(await dbQuery(LAN_DB,"SELECT id FROM brands WHERE name='p4 late'")).rows.length);
      assert.equal(await count(),0);
      assert.equal((await dbQuery(LAN_DB,"SELECT status FROM products WHERE id=$1",[removed])).rows[0].status,"inactive");
      assert.equal((await dbQuery(LAN_DB,"SELECT status FROM products WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)",[overrideVariantId])).rows[0].status,"inactive");
    } finally {await late.end();}
  });

  it("applies cloud quantity effects once without increasing the offline grant",async()=>{
    await dbQuery(LAN_DB,`INSERT INTO serial_numbers(business_id,location_id,variant_id,serial_number,status)
      VALUES ($1,$2,$3,'p4-stale','in_stock'),($1,$2,$3,'p4-sold','sold')`,[businessId,locationId,variantId]);
    await dbQuery(LAN_DB,`INSERT INTO serial_numbers(business_id,location_id,variant_id,serial_number,status)
      VALUES ($1,$2,$3,'phase5-cloud-sold','in_stock')`,[businessId,locationId,variantId]);
    await dbQuery(CLOUD_DB,`INSERT INTO serial_numbers(business_id,location_id,variant_id,serial_number,status)
      VALUES ($1,$2,$3,'phase5-cloud-sold','sold')`,[businessId,locationId,variantId]);
    await dbQuery(CLOUD_DB,"UPDATE inventory_stock SET quantity=quantity+2.125 WHERE variant_id=$1",[variantId]);
    await dbQuery(CLOUD_DB,"UPDATE inventory_stock SET quantity=quantity-0.125 WHERE variant_id=$1",[variantId]);
    await waitFor("confirmed inventory",async()=>!!(await dbQuery(LAN_DB,`SELECT 1 FROM store_stock_position
      WHERE variant_id=$1 AND physical=3 AND assigned=1 AND pending=0 AND available_before_holds=1`,[variantId])).rows.length);
    assert.deepEqual((await dbQuery(LAN_DB,"SELECT status FROM serial_numbers WHERE serial_number LIKE 'p4-%' ORDER BY serial_number")).rows.map(r=>r.status),["sold","quarantined"]);
    assert.equal((await dbQuery(LAN_DB,"SELECT status FROM serial_numbers WHERE serial_number='phase5-cloud-sold'")).rows[0].status,"sold");
    const effects=await dbQuery(LAN_DB,"SELECT sum(delta) AS n,count(*)::int AS effects FROM confirmed_effects WHERE variant_id=$1",[variantId]);
    assert.equal(Number(effects.rows[0].n),3);
    assert.equal(effects.rows[0].effects,(await dbQuery(CLOUD_DB,"SELECT count(*)::int AS n FROM stock_effects WHERE variant_id=$1",[variantId])).rows[0].n);
    assert.equal(Number((await dbQuery(LAN_DB,"SELECT quantity FROM inventory_stock WHERE variant_id=$1",[variantId])).rows[0].quantity),1);
  });

  it("escalates a disputed receipt and retries only the original event without another sale",async()=>{
    const {lan,lanToken}=stage5;
    const {rows:[event]}=await dbQuery(LAN_DB,`UPDATE sync_outbox SET state='needs_review',receipt=NULL
      WHERE event_id=(SELECT event_id FROM sync_outbox WHERE kind='sale' AND generation=3 AND state='acknowledged'
        ORDER BY seq LIMIT 1) RETURNING event_id,entity_id`,[]);
    const health=await lan("GET","/api/sync/recovery",undefined,lanToken);
    assert.equal(health.status,200,JSON.stringify(health.json));
    assert.ok(health.json.data.pending>=1 && health.json.data.failures>=1);
    const check=await lan("POST","/api/sync/recovery",{reference:event.event_id,request:crypto.randomUUID(),decision:"inspect"},lanToken);
    assert.equal(check.status,200,JSON.stringify(check.json));
    assert.equal(check.json.data.state,"applied_review");
    assert.equal(check.json.data.verifiable,false);
    const action=async(input:object)=>lan("POST","/api/sync/review",input,lanToken);
    const escalate={event:event.event_id,request:crypto.randomUUID(),action:"escalate"};
    assert.equal((await action(escalate)).status,200);
    assert.equal((await action(escalate)).status,200);
    const review=await lan("GET","/api/sync/review?search="+event.entity_id,undefined,lanToken);
    assert.equal(review.json.data.receipts[0].last_action,"escalate");
    const retry={...escalate,request:crypto.randomUUID(),action:"retry"};
    assert.equal((await action(retry)).status,200);
    assert.equal((await action(retry)).status,200);
    await waitFor("retry acknowledged",async()=>!!(await dbQuery(LAN_DB,
      "SELECT FROM sync_outbox WHERE event_id=$1 AND state='acknowledged'",[event.event_id])).rowCount);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM store_review_actions WHERE event_id=$1",[event.event_id])).rowCount,2);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM accepted_receipts WHERE origin_uuid=$1",[event.entity_id])).rowCount,1);
    assert.equal((await action({...retry,request:crypto.randomUUID()})).status,409);
  });

  it("mirrors a cloud refund once by original UUID after a late transaction, without a second payment",async()=>{
    const {lan,lanToken}=stage5;
    const {rows:[item]}=await dbQuery(CLOUD_DB,`SELECT a.origin_uuid,i.id FROM accepted_receipts a JOIN sale_items i
      ON i.sale_id=a.sale_id WHERE a.origin_generation=3 AND i.quantity=1 LIMIT 1`,[]);
    const {Client}=await import("pg");
    const late=new Client({connectionString:CLOUD_URL});
    await late.connect();
    try{
      await late.query("BEGIN");
      await late.query(`INSERT INTO branch_activity(business_id,location_id,kind,ref,state)
        VALUES($1,$2,'transfer',490001,'shipped')`,[businessId,locationId]);
      const refund=()=>cloudApi("POST","/api/sold_products/refund/"+item.id,{reason:"damaged",disposition:"restock"});
      const result=await refund();
      assert.equal(result.status,200,JSON.stringify(result.json));
      assert.equal((await refund()).status,409);
      assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM branch_activity WHERE kind='refund' AND origin=$1",[item.origin_uuid])).rowCount,1);
      await late.query("COMMIT");
    }finally{await late.end();}
    await waitFor("confirmed correction",async()=>!!(await dbQuery(LAN_DB,
      "SELECT FROM branch_activity WHERE kind='refund' AND origin=$1",[item.origin_uuid])).rowCount);
    const review=await lan("GET","/api/sync/review?search="+item.origin_uuid,undefined,lanToken);
    assert.equal(review.status,200);
    assert.equal(review.json.data.activity[0].kind,"refund");
    assert.ok(review.json.data.activity[0].confirmed_invoice);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM branch_activity WHERE kind='transfer' AND ref=490001")).rowCount,1);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM sale_refunds")).rowCount,0);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM hardware_commands")).rowCount,0);
  });

  it("delivers review cases once and only links a correction on the original receipt",async()=>{
    const {lan,lanToken}=stage5;
    const posting=(await dbQuery(LAN_DB,"SELECT * FROM branch_activity WHERE kind='refund' LIMIT 1")).rows[0];
    const path="/api/sync/cases", resolve=path+"/resolve";
    const open=(body:any)=>lan("POST",path,body,lanToken);
    const data={id:crypto.randomUUID(),origin:posting.origin,kind:"refund",reason:"damaged"};
    assert.equal((await open({...data,amount:1})).status,400);
    assert.equal((await open({...data,origin:crypto.randomUUID()})).status,409);
    const created=await open(data);
    assert.equal(created.status,202,JSON.stringify(created.json));
    assert.equal((await open(data)).status,202);
    assert.equal((await open({...data,id:crypto.randomUUID()})).status,409);
    assert.equal((await open({...data,kind:"void"})).status,409);
    const decision={id:data.id,outcome:"linked",activity:posting.event_id};
    assert.equal((await lan("POST",resolve,decision,lanToken)).status,404);
    await waitFor("case uploaded",async()=>!!(await dbQuery(CLOUD_DB,"SELECT FROM store_cases WHERE id=$1",[data.id])).rowCount);
    const headers={"X-Location-Id":String(locationId)};
    const decide=(body:any)=>cloudApi("POST",resolve,body,headers);
    assert.equal((await decide({...decision,activity:crypto.randomUUID()})).status,409);
    const results=await Promise.all([decide(decision),decide(decision)]);
    for(const result of results)assert.equal(result.status,200,JSON.stringify(result.json));
    assert.equal((await decide({...decision,activity:null,outcome:"declined"})).status,409);
    await waitFor("store received decision",async()=>!!(await dbQuery(LAN_DB,
      "SELECT FROM case_decisions WHERE case_id=$1 AND activity=$2",[data.id,posting.event_id])).rowCount);
    const review=await lan("GET","/api/sync/review?search="+data.origin,undefined,lanToken);
    assert.equal(review.json.data.cases[0].outcome,"linked");
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM branch_activity WHERE kind='refund' AND origin=$1",[data.origin])).rowCount,1);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM sale_refunds")).rowCount,0);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM hardware_commands")).rowCount,0);
  });

  it("reserves cloud authority, pays a return independently and survives a lost acknowledgement",async()=>{
    const {lan,lanToken}=stage5;
    const post=(path:string,body:object)=>lan("POST",path,body,lanToken);
    const path="/api/sales/cash-authority";
    const activated=await cloudApi("POST","/api/finance/activation",
      {accounts:[{name:"Store test cash",type:"cash",openingBalance:100}]});
    assert.equal(activated.status,201,JSON.stringify(activated.json));
    // Re-enable the second test product to exercise two sales made during the outage.
    await dbQuery(CLOUD_DB,"UPDATE products SET status='active' WHERE id=(SELECT product_id FROM product_variants WHERE id=$1)",[overrideVariantId]);
    const grant={id:crypto.randomUUID(),ceiling:550,confirm:true,corrections:true};
    const authorize=(body:object)=>cloudApi("POST",path,body,{"X-Location-Id":String(locationId)});
    assert.equal((await authorize({...grant,ceiling:100.001})).status,400);
    const approved=await authorize(grant);
    assert.equal(approved.status,200,JSON.stringify(approved.json));
    assert.equal((await authorize(grant)).status,200);
    assert.equal((await authorize({...grant,id:crypto.randomUUID()})).status,409);
    await waitFor("manager allowance",async()=>!!(await dbQuery(LAN_DB,"SELECT FROM cash_authority WHERE id=$1",[grant.id])).rowCount);
    await waitFor("second product active",async()=>!!(await dbQuery(LAN_DB,
      "SELECT FROM products WHERE id=(SELECT product_id FROM product_variants WHERE id=$1) AND status='active'",[overrideVariantId])).rowCount);
    const opened=await post("/api/registers/"+registerId+"/open",{openingCash:100});
    assert.equal(opened.status,201,JSON.stringify(opened.json));
    const sale=await post("/api/sales",{saleDate:new Date().toISOString(),customerId:null,
      payments:[{method:"cash",amount:137.5,tendered:137.5}],discount:null,vatPercent:0,
      idempotencyKey:crypto.randomUUID(),items:[{variantId:overrideVariantId,quantity:1,unitPrice:125,discount:null}]});
    assert.equal(sale.status,201,JSON.stringify(sale.json));
    const status=await lan("GET",path,undefined,lanToken);
    assert.equal(status.status,200,JSON.stringify(status.json));
    assert.equal(status.json.data.holds.length,1,JSON.stringify(status.json));
    const {origin}=status.json.data.holds[0];
    assert.equal((await lan("GET",path+"?origin=bad",undefined,lanToken)).status,400);
    assert.equal((await lan("GET",path+"?origin="+origin,undefined,lanToken)).json.data.holds[0].origin,origin);
    assert.equal((await lan("GET",path+"?origin="+crypto.randomUUID(),undefined,lanToken)).json.data.holds.length,0);
    await waitFor("cloud hold",async()=>!!(await dbQuery(CLOUD_DB,"SELECT FROM cash_holds WHERE origin=$1",[origin])).rowCount);
    const item=(await dbQuery(CLOUD_DB,"SELECT i.id FROM cash_holds h JOIN sale_items i ON i.sale_id=h.sale_id WHERE origin=$1",[origin])).rows[0];
    const normal=()=>cloudApi("POST","/api/sold_products/refund/"+item.id,{reason:"damaged",disposition:"restock"});
    assert.equal((await normal()).status,409);
    stopServer(cloudProc);
    cloudProc=null;
    await waitFor("cloud offline for payout",async()=>!await serverUp(CLOUD_PORT),15000);
    const body={origin,event:crypto.randomUUID(),amount:137.5,confirm:true,reason:"damaged"};
    const pay=(input:object)=>post("/api/sales/cash-return",input);
    try{
      assert.equal((await pay({...body,amount:99})).status,409);
      assert.equal((await pay({...body,confirm:false})).status,400);
      // Simulate losing the durable upload queue just before committing a
      // payout. A refund, its drawer entry and its event must all roll back.
      await dbQuery(LAN_DB,"ALTER TABLE cash_delivery ADD CONSTRAINT qa_unavailable CHECK(false) NOT VALID");
      try{
        const blocked=await pay(body);
        assert.ok(blocked.status>=400,JSON.stringify(blocked.json));
        assert.equal((await dbQuery(LAN_DB,"SELECT FROM cash_outcomes WHERE origin=$1",[origin])).rowCount,0);
        assert.equal((await dbQuery(LAN_DB,"SELECT FROM register_transactions WHERE type='cash_refund'")).rowCount,0);
        assert.equal((await dbQuery(LAN_DB,"SELECT FROM sale_refunds")).rowCount,0);
      }finally{
        await dbQuery(LAN_DB,"ALTER TABLE cash_delivery DROP CONSTRAINT qa_unavailable");
      }
      const pair=await Promise.all([pay(body),pay(body)]);
      for(const r of pair)assert.equal(r.status,200,JSON.stringify(r.json));
      assert.deepEqual(pair.map(r=>r.json.data.replay).sort(),[false,true]);
      assert.equal((await pay({...body,event:crypto.randomUUID()})).status,409);
      assert.equal((await post("/api/sales/cash-release",{...body,reason:"released"})).status,409);
      assert.equal((await dbQuery(LAN_DB,"SELECT FROM register_transactions WHERE type='cash_refund' AND amount=137.5")).rowCount,1);
      assert.equal(Number((await dbQuery(LAN_DB,"SELECT quantity FROM inventory_stock WHERE variant_id=$1",[overrideVariantId])).rows[0].quantity),7);
      const sell=async(quantity:number)=>{
        const key=crypto.randomUUID();
        const receipt=await post("/api/sales",{saleDate:new Date().toISOString(),customerId:null,
          payments:[{method:"cash",amount:137.5*quantity,tendered:137.5*quantity}],discount:null,vatPercent:0,
          idempotencyKey:key,items:[{variantId:overrideVariantId,quantity,unitPrice:125,discount:null}]});
        assert.equal(receipt.status,201,JSON.stringify(receipt.json));
        return (await dbQuery(LAN_DB,"SELECT h.origin FROM cash_holds h JOIN sales s ON s.id=h.sale_id WHERE s.idempotency_key=$1",[key])).rows[0].origin;
      };
      const cancel={...body,origin:await sell(1),event:crypto.randomUUID(),reason:"void_error"};
      const voidPath="/api/sales/cash-void";
      assert.equal((await pay(cancel)).status,400);
      const voids=await Promise.all([post(voidPath,cancel),post(voidPath,cancel)]);
      for(const v of voids)assert.equal(v.status,200,JSON.stringify(v.json));
      assert.deepEqual(voids.map(v=>v.json.data.replay).sort(),[false,true]);
      assert.equal((await post(voidPath,{...cancel,event:crypto.randomUUID()})).status,409);
      assert.equal((await dbQuery(LAN_DB,"SELECT FROM register_transactions WHERE reference_type='sale_cancel' AND amount=137.50")).rowCount,1);
      const partial={...body,origin:await sell(2),event:crypto.randomUUID(),detail:{line:1,quantity:1}};
      assert.equal((await pay({...partial,amount:125})).status,409);
      const returned=await pay(partial);
      assert.equal(returned.status,200,JSON.stringify(returned.json));
      assert.equal((await pay({...partial,detail:{line:1,quantity:2}})).status,409);
      const exchange={...body,origin:await sell(1),event:crypto.randomUUID(),replacement:await sell(1)};
      assert.equal((await pay({...exchange,replacement:exchange.origin})).status,409);
      const exchanged=await pay(exchange);
      assert.equal(exchanged.status,200,JSON.stringify(exchanged.json));
      assert.equal((await post("/api/sales/cash-release",{...body,event:crypto.randomUUID(),origin:exchange.replacement,reason:"released"})).status,200);
      for(let i=0;i<2;i++){
        const receipt=await post("/api/sales",{saleDate:new Date().toISOString(),customerId:null,
          payments:[{method:"cash",amount:137.5,tendered:137.5}],discount:null,vatPercent:0,
          idempotencyKey:crypto.randomUUID(),items:[{variantId:overrideVariantId,quantity:1,unitPrice:125,discount:null}]});
        assert.equal(receipt.status,201,JSON.stringify(receipt.json));
        const held=(await dbQuery(LAN_DB,"SELECT h.origin FROM cash_holds h LEFT JOIN cash_outcomes o USING(origin) WHERE o.origin IS NULL")).rows;
        assert.equal(held.length,1);
        const extra={...body,origin:held[0].origin,amount:137.5,event:crypto.randomUUID()};
        assert.equal((await pay(extra)).status,409,"cannot overspend allowance");
        if(i===0) assert.equal((await post("/api/sales/cash-release",{...extra,reason:"released"})).status,200);
      }
      const closed=await post("/api/sessions/"+opened.json.data.id+"/close",{countedCash:650});
      assert.equal(closed.status,200,JSON.stringify(closed.json));
      assert.equal(Number((await dbQuery(LAN_DB,"SELECT expected_cash FROM register_sessions WHERE id=$1",[opened.json.data.id])).rows[0].expected_cash),650);
    } finally {
      cloudProc=spawnServer({...process.env,PORT:String(CLOUD_PORT),DATABASE_URL:CLOUD_URL,AUTH_JWT_SECRET:JWT,
        JOBS_ENABLED:"false",AUTH_RATE_LIMIT_MAX:"10000",EZPOS_SYNC_ENABLED:"false",EZPOS_ENROLLMENT_ENABLED:"true"},openSync(CLOUD_LOG,"a"));
      await waitFor("cloud restored",()=>serverUp(CLOUD_PORT),60000);
    }
    const delivered=async()=>!!(await dbQuery(LAN_DB,"SELECT FROM cash_delivery WHERE origin=$1 AND confirmed_at IS NOT NULL AND remote_refund IS NOT NULL",[origin])).rowCount;
    await waitFor("cash delivery",delivered);
    const proof=(await dbQuery(LAN_DB,"SELECT * FROM cash_outcomes WHERE origin=$1",[origin])).rows[0];
    const remoteProof=(await dbQuery(CLOUD_DB,"SELECT * FROM cash_outcomes WHERE origin=$1",[origin])).rows[0];
    assert.equal(proof.event_id,remoteProof.event_id);
    assert.equal(proof.recorded_at.toISOString(),remoteProof.recorded_at.toISOString());
    await waitFor("manual and close releases",async()=>(await dbQuery(CLOUD_DB,"SELECT FROM cash_outcomes WHERE reason='released'")).rowCount===3);
    await waitFor("all corrections acknowledged",async()=>(await dbQuery(LAN_DB,
      "SELECT FROM cash_delivery WHERE confirmed_at IS NOT NULL")).rowCount===7);
    for(const db of [LAN_DB,CLOUD_DB]){
      assert.equal((await dbQuery(db,"SELECT FROM cash_outcomes o JOIN sales s ON s.id=o.void_sale WHERE s.status='cancelled'")).rowCount,1);
      assert.equal((await dbQuery(db,"SELECT FROM cash_outcomes WHERE replacement IS NOT NULL")).rowCount,1);
      assert.equal((await dbQuery(db,"SELECT FROM cash_outcomes WHERE detail IS NOT NULL AND payout=137.5")).rowCount,1);
      assert.equal(Number((await dbQuery(db,"SELECT remaining FROM store_budget WHERE variant_id=$1",[overrideVariantId])).rows[0].remaining),1);
    }
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM journal_entries j JOIN cash_outcomes o ON j.source_id=o.void_sale WHERE j.source_type='sale' AND j.status='reversed'")).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM register_transactions WHERE reference_type='sale_cancel'")).rowCount,0);
    await dbQuery(LAN_DB,"UPDATE cash_delivery SET confirmed_at=NULL,remote_refund=NULL WHERE origin=$1",[origin]);
    await waitFor("cash acknowledgement replay",delivered);
    for(const db of [LAN_DB,CLOUD_DB]){
      assert.equal((await dbQuery(db,"SELECT FROM cash_holds h JOIN sale_refunds r ON r.sale_id=h.sale_id WHERE h.origin=$1",[origin])).rowCount,1);
      assert.equal((await dbQuery(db,"SELECT FROM cash_outcomes WHERE event_id=$1",[body.event])).rowCount,1);
    }
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM register_transactions WHERE type='cash_refund'")).rowCount,0);
    const entries=(await dbQuery(CLOUD_DB,`SELECT j.id,sum(l.debit)::float debit,sum(l.credit)::float credit,
      sum(l.debit) FILTER(WHERE l.description='Sales returns')::float net
      FROM journal_entries j JOIN journal_entry_lines l ON j.id=l.entry_id
      JOIN cash_outcomes o ON j.source_id=o.refund_id JOIN businesses b ON b.id=j.business_id
      WHERE o.origin=$1 AND j.source_type='sale_refund' AND j.status='posted'
      AND j.entry_date=(o.recorded_at AT TIME ZONE b.timezone)::date GROUP BY j.id`,[origin])).rows;
    assert.equal(entries.length,1);
    assert.equal(entries[0].debit,137.5);
    assert.equal(entries[0].credit,137.5);
    assert.equal(entries[0].net,125);
    assert.equal((await dbQuery(LAN_DB,"SELECT FROM journal_entries WHERE source_type='sale_refund'")).rowCount,0);
    assert.equal((await normal()).status,409);
    await waitFor("cash shift evidence",async()=>!!(await dbQuery(CLOUD_DB,
      "SELECT FROM shift_history WHERE session_id=$1 AND evidence->>'type'='cash_refund' AND evidence->>'return_event'=$2",[opened.json.data.id,body.event])).rowCount);
  });

  it("reserves owner work and settles cash, deliveries and damaged stock exactly once after disconnection",async()=>{
    const {lan,lanToken}=stage5;
    const path="/api/sales/store-work";
    const send=(data:object)=>lan("POST",path,data,lanToken);
    const headers={"X-Location-Id":String(locationId)};
    const create=(data:object)=>cloudApi("POST",path,data,headers);
    const seed=async(query:string,args:unknown[])=>Number((await dbQuery(CLOUD_DB,query,args)).rows[0].id);
    const pair=[businessId,locationId];
    const debt=await seed(`INSERT INTO sales(business_id,location_id,customer_id,status,invoice_number,purchase_date,
      subtotal,final_total,due_amount,payment_status) SELECT $1,$2,id,'completed','DUE-QA',now(),60,60,60,'unpaid'
      FROM customers WHERE business_id=$1 LIMIT 1 RETURNING id`,pair);
    const expense=await seed(`INSERT INTO expenses(business_id,location_id,title,expense_date,amount)
      VALUES($1,$2,'Shop cleaning',CURRENT_DATE,12) RETURNING id`,pair);
    const supplier=await seed("INSERT INTO suppliers(business_id,name) VALUES($1,'Test supplier') RETURNING id",[businessId]);
    async function order(received:boolean){
      const purchase=await seed(`INSERT INTO purchases(business_id,location_id,supplier_id,purchase_order_number,
        subtotal,total_amount,due_amount,status,discount,tax,shipping_cost,purchase_date)
        VALUES($1,$2,$3,$4,40,40,40,$5,0,0,0,now()) RETURNING id`,
        [...pair,supplier,received?"QA-PAID":"QA-STOCK",received?"received":"ordered"]);
      await dbQuery(CLOUD_DB,`INSERT INTO purchase_items(business_id,purchase_id,variant_id,quantity,received_quantity,unit_cost)
        VALUES($1,$2,$3,1,$4,40)`,[businessId,purchase,overrideVariantId,received?1:0]);
      return purchase;
    }
    const bill=await order(true),incoming=await order(false);
    const from=await seed("INSERT INTO locations(business_id,name) VALUES($1,'QA source') RETURNING id",[businessId]);
    const transfer=await seed(`INSERT INTO stock_transfers(business_id,to_location_id,from_location_id,transfer_number,status,shipped_at)
      VALUES($1,$2,$3,'QA-TR','shipped',now()) RETURNING id`,[...pair,from]);
    await dbQuery(CLOUD_DB,`INSERT INTO stock_transfer_items(business_id,transfer_id,variant_id,quantity,quantity_shipped,unit_cost)
      VALUES($1,$2,$3,1,1,40)`,[businessId,transfer,overrideVariantId]);
    await waitFor("current agent supports work",async()=>!!(await dbQuery(CLOUD_DB,
      "SELECT FROM pos_terminals WHERE is_sync_agent AND device_info->>'workGeneration'=server_generation::text")).rowCount);
    const jobs=[["collection",debt,30],["expense",expense,12],["supplier",bill,20],
      ["purchase",incoming,1],["transfer",transfer,1],["damage",overrideVariantId,1]] as const;
    const errors:string[]=[];
    for(const [kind,target,amount] of jobs){
      const input={id:crypto.randomUUID(),kind,target,amount,confirm:true};
      const response=await create(input);
      if(response.status!==200){errors.push(kind+" "+response.status+" "+JSON.stringify(response.json));continue;}
      assert.equal((await create(input)).status,200);
      assert.equal((await create({...input,id:crypto.randomUUID()})).status,409);
    }
    assert.deepEqual(errors,[]);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM sale_payments WHERE sale_id=$1",[debt])).rowCount,0);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM purchase_payments WHERE purchase_id=$1",[bill])).rowCount,0);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM expense_payments WHERE expense_id=$1",[expense])).rowCount,0);
    await assert.rejects(dbQuery(CLOUD_DB,"UPDATE sales SET due_amount=10 WHERE id=$1",[debt]),/Reserved for store work/);
    await waitFor("work list",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_work")).rowCount===jobs.length);
    const list=await lan("GET",path,undefined,lanToken);
    assert.equal(list.status,200);
    const opened=await lan("POST","/api/registers/"+registerId+"/open",{openingCash:100},lanToken);
    assert.equal(opened.status,201,JSON.stringify(opened.json));
    stopServer(cloudProc);cloudProc=null;
    try{
      await waitFor("cloud offline for store work",async()=>!await serverUp(CLOUD_PORT),15000);
      for(const row of list.json.data.rows){
        const input={id:row.id,event:crypto.randomUUID(),amount:row.terms.amount,digest:row.digest,action:"completed",confirm:true};
        assert.equal((await send({...input,amount:2})).status,409);
        const responses=await Promise.all([send(input),send(input)]);
        for(const r of responses)assert.equal(r.status,200,row.kind+" "+JSON.stringify(r.json));
        assert.deepEqual(responses.map(r=>r.json.data.replay).sort(),[false,true]);
        assert.equal((await send({...input,event:crypto.randomUUID()})).status,409);
      }
      const review=list.json.data.rows[0];
      await dbQuery(LAN_DB,"UPDATE store_delivery SET needs_review=true,attempts=10 WHERE id=$1",[review.id]);
      const retry={id:review.id,event:crypto.randomUUID(),action:"retry",amount:review.terms.amount,digest:review.digest,confirm:true};
      assert.equal((await send(retry)).status,200);
      assert.equal((await send(retry)).status,409);
      assert.equal((await dbQuery(LAN_DB,"SELECT FROM register_transactions WHERE reference_type='store_work'")).rowCount,3);
      const closed=await lan("POST","/api/sessions/"+opened.json.data.id+"/close",{countedCash:98},lanToken);
      assert.equal(closed.status,200,JSON.stringify(closed.json));
      assert.equal(Number((await dbQuery(LAN_DB,"SELECT expected_cash FROM register_sessions WHERE id=$1",[opened.json.data.id])).rows[0].expected_cash),98);
    }finally{
      cloudProc=spawnServer({...process.env,PORT:String(CLOUD_PORT),DATABASE_URL:CLOUD_URL,AUTH_JWT_SECRET:JWT,
        JOBS_ENABLED:"false",AUTH_RATE_LIMIT_MAX:"10000",EZPOS_SYNC_ENABLED:"false",EZPOS_ENROLLMENT_ENABLED:"true"},openSync(CLOUD_LOG,"a"));
      await waitFor("work receiver restored",()=>serverUp(CLOUD_PORT),60000);
    }
    const confirmed=async()=>(await dbQuery(LAN_DB,"SELECT FROM store_delivery WHERE confirmed_at IS NOT NULL")).rowCount===jobs.length;
    await waitFor("all work confirmed",confirmed);
    await dbQuery(LAN_DB,"UPDATE store_delivery SET confirmed_at=NULL");
    await waitFor("all work confirmed after lost responses",confirmed);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM sale_payments WHERE sale_id=$1 AND amount=30",[debt])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM purchase_payments WHERE purchase_id=$1 AND amount=20",[bill])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM expense_payments WHERE expense_id=$1 AND amount=12",[expense])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM purchase_items WHERE purchase_id=$1 AND received_quantity=1",[incoming])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM stock_transfer_items WHERE transfer_id=$1 AND quantity_received=1",[transfer])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM register_transactions WHERE reference_type='store_work'")).rowCount,0);
    for(const db of [CLOUD_DB,LAN_DB])assert.equal((await dbQuery(db,"SELECT FROM store_budget WHERE variant_id=$1 AND remaining=0",[overrideVariantId])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,`SELECT FROM journal_entries j JOIN store_decisions d ON j.source_id=d.posting_id
      JOIN store_work w ON w.id=d.id WHERE j.source_type='store_damage' AND j.status='posted' AND w.kind='damage'`)).rowCount,1);
    const journals=await dbQuery(CLOUD_DB,`SELECT j.source_type, sum(l.debit)::float8 AS debit, sum(l.credit)::float8 AS credit
      FROM journal_entries j JOIN journal_entry_lines l ON l.entry_id=j.id WHERE j.status='posted'
      AND j.source_type IN ('sale_due_collection','expense_payment','purchase_payment','purchase_receive','store_damage')
      GROUP BY j.source_type`);
    const totals:Record<string,number>={sale_due_collection:30,expense_payment:12,purchase_payment:20,purchase_receive:40,store_damage:40};
    assert.equal(journals.rowCount,5);
    for(const row of journals.rows){
      assert.equal(row.debit,totals[row.source_type]);
      assert.equal(row.credit,row.debit);
    }
    await waitFor("reconciled damage",async()=>!!(await dbQuery(LAN_DB,
      "SELECT FROM store_stock_position WHERE variant_id=$1 AND assigned=0 AND pending=0 AND available_before_holds=0",
      [overrideVariantId])).rowCount);
    await waitFor("cash evidence confirmed",async()=>(await dbQuery(CLOUD_DB,"SELECT FROM shift_history WHERE evidence->>'reference_type'='store_work'")).rowCount===3);
  });

  it("settles partial dues, expense, tracked purchase, count and transfer request from offline allowances",async()=>{
    const {lan,lanToken}=stage5;
    const path="/api/sales/store-work";
    const headers={"X-Location-Id":String(locationId)};
    const send=(data:object)=>lan("POST",path,data,lanToken);
    const id=async(query:string,args:unknown[]=[])=>Number((await dbQuery(CLOUD_DB,query,args)).rows[0].id);
    const debt=await id("SELECT id FROM sales WHERE invoice_number='DUE-QA'");
    const bill=await id("SELECT id FROM purchases WHERE purchase_order_number='QA-PAID'");
    const supplier=await id("SELECT supplier_id AS id FROM purchases WHERE id=$1",[bill]);
    const destination=await id("SELECT id FROM locations WHERE name='QA source'");
    const category=await id("INSERT INTO expense_categories(business_id,category_name) VALUES($1,'QA travel') RETURNING id",[businessId]);
    const tracked=(type:string)=>id(`WITH p AS (INSERT INTO products(business_id,name,tracking_type,unit_id,status)
        VALUES($1,$2,$3,$4,'active') RETURNING id) INSERT INTO product_variants(business_id,product_id,sku,selling_price,status)
        SELECT $1,id,$2,100,'active' FROM p RETURNING id`,[businessId,"QA-"+type,type,unitId]);
    const batch=await tracked("batch"),serial=await tracked("serial");
    const jobs=[["collection",debt,30],["supplier",bill,20],["spend",category,15],
      ["order",supplier,200],["dispatch",destination,2],["count",variantId,1]] as const;
    for(const [kind,target,amount] of jobs){
      const search=await cloudApi("GET",path+"?options="+kind,undefined,headers);
      assert.equal(search.status,200,kind+JSON.stringify(search.json));
      assert.ok(search.json.data.some((r:{id:number})=>r.id===target),kind);
      const data={id:crypto.randomUUID(),kind,target,amount,flexible:true,confirm:true};
      const made=await cloudApi("POST",path,data,headers);
      assert.equal(made.status,200,kind+" "+JSON.stringify(made.json));
      assert.equal((await cloudApi("POST",path,{...data,id:crypto.randomUUID()},headers)).status,409);
    }
    await waitFor("allowances and tracked products",async()=>
      (await dbQuery(LAN_DB,"SELECT FROM store_work WHERE terms ? 'allowance'")).rowCount===6 &&
      (await dbQuery(LAN_DB,"SELECT FROM product_variants WHERE id IN ($1,$2)",[serial,batch])).rowCount===2);
    const list=await lan("GET",path,undefined,lanToken);
    assert.equal(list.status,200);
    const opened=await lan("POST","/api/registers/"+registerId+"/open",{openingCash:100},lanToken);
    assert.equal(opened.status,201);
    const photo=Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(20),Buffer.from([255,217])]).toString("base64");
    const lines=[{variant:batch,quantity:2,received:1,cost:40,tracking:"batch",batch:"B-09",manufactured:"2025-01-01",expiry:"2035-12-31"},
      {variant:serial,quantity:2,received:2,cost:40,tracking:"serial",serials:["QA-091","QA-092"]}];
    const inputs:Record<string,object>={collection:{amount:12.25},supplier:{amount:9},spend:{amount:11,title:"Taxi",payee:"Driver",photo},
      order:{amount:15,lines},count:{expected:1,observed:0,reason:"waste"},dispatch:{quantity:1,variant:overrideVariantId}};
    stopServer(cloudProc);cloudProc=null;
    try{
      await waitFor("cloud offline for variable amounts",async()=>!await serverUp(CLOUD_PORT),15000);
      const catalog=await lan("GET",path+"?options=catalog&q=QA-",undefined,lanToken);
      assert.equal(catalog.status,200);
      assert.ok(catalog.json.data.some((r:{id:number})=>r.id===serial));
      for(const row of list.json.data.rows.filter((r:{terms:{allowance?:unknown}})=>r.terms.allowance)){
        const instruction={type:row.kind,approved:true,...inputs[row.kind]};
        const input={id:row.id,event:crypto.randomUUID(),amount:row.terms.amount,digest:row.digest,action:"completed",confirm:true,instruction};
        assert.equal((await send({...input,instruction:{...instruction,approved:false}})).status,400);
        assert.equal((await send({...input,instruction:undefined})).status,409);
        const wrong=row.kind==="order"?{lines:[lines[0],{...lines[1],serials:["X","X"]}]}:row.kind==="count"?{expected:2}:
          row.kind==="dispatch"?{quantity:3}:{amount:row.terms.amount+1};
        assert.equal((await send({...input,instruction:{...instruction,...wrong}})).status,409);
        if(row.kind==="count"){
          assert.equal((await send(input)).status,409,"another browser holds the last assigned unit");
          assert.equal((await dbQuery(LAN_DB,"SELECT FROM store_decisions WHERE id=$1",[row.id])).rowCount,0);
          // Model the unused unit surrendered by the isolated browser fixture.
          await dbQuery(LAN_DB,"UPDATE offline_allocations SET allocated_qty=consumed_qty WHERE variant_id=$1 AND status='active'",[variantId]);
        }
        const result=await send(input);
        assert.equal(result.status,200,row.kind+" "+JSON.stringify(result.json));
        assert.equal((await send(input)).json.data.replay,true);
        if(row.kind==="collection")assert.equal((await send({...input,instruction:{...instruction,amount:10}})).status,409);
      }
      const closed=await lan("POST","/api/sessions/"+opened.json.data.id+"/close",{countedCash:77.25},lanToken);
      assert.equal(closed.status,200);
      assert.equal(Number((await dbQuery(LAN_DB,"SELECT expected_cash FROM register_sessions WHERE id=$1",[opened.json.data.id])).rows[0].expected_cash),77.25);
    }finally{
      cloudProc=spawnServer({...process.env,PORT:String(CLOUD_PORT),DATABASE_URL:CLOUD_URL,AUTH_JWT_SECRET:JWT,
        JOBS_ENABLED:"false",AUTH_RATE_LIMIT_MAX:"10000",EZPOS_SYNC_ENABLED:"false",EZPOS_ENROLLMENT_ENABLED:"true"},openSync(CLOUD_LOG,"a"));
      await waitFor("allowance receiver restored",()=>serverUp(CLOUD_PORT),60000);
    }
    const delivered=async()=>(await dbQuery(LAN_DB,`SELECT FROM store_delivery s JOIN store_decisions d USING(id)
      WHERE d.instruction IS NOT NULL AND s.confirmed_at IS NOT NULL`)).rowCount===6;
    await waitFor("allowance posting",delivered);
    await dbQuery(LAN_DB,"UPDATE store_delivery SET confirmed_at=NULL WHERE id IN (SELECT id FROM store_decisions WHERE instruction IS NOT NULL)");
    await waitFor("allowance replay",delivered);
    for(const query of [
      "SELECT FROM sales WHERE invoice_number='DUE-QA' AND due_amount=17.75",
      "SELECT FROM purchases WHERE purchase_order_number='QA-PAID' AND due_amount=11",
      "SELECT FROM expenses WHERE title='Taxi' AND paid_amount=11",
      "SELECT FROM purchases WHERE notes LIKE 'Store order %' AND paid_amount=15 AND total_amount=160",
      "SELECT FROM stock_transfers WHERE notes LIKE 'Store request %'",
      "SELECT FROM store_decisions WHERE instruction->>'type'='count' AND instruction->>'reason'='waste'"
    ])assert.equal((await dbQuery(CLOUD_DB,query)).rowCount,1,query);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM serial_numbers WHERE variant_id=$1",[serial])).rowCount,2);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM store_decisions WHERE instruction->>'photo'=$1",[photo])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM inventory_batches WHERE variant_id=$1 AND batch_number='B-09' AND quantity_received=1",[batch])).rowCount,1);
    const totals=await dbQuery(CLOUD_DB,`SELECT source_type,sum(debit)::float8 AS dr,sum(credit)::float8 AS cr
      FROM journal_entries j JOIN journal_entry_lines l ON j.id=l.entry_id
      WHERE j.status='posted' AND source_type IN ('purchase_receive','purchase_payment','expense','sale_due_collection','store_damage')
      GROUP BY source_type`);
    const amounts:Record<string,number>={purchase_receive:160,purchase_payment:44,expense:11,sale_due_collection:42.25,store_damage:80};
    assert.equal(totals.rowCount,5);
    for(const entry of totals.rows){
      assert.equal(entry.dr,entry.cr);
      assert.equal(entry.dr,amounts[entry.source_type],entry.source_type);
    }
    await waitFor("cash evidence for allowances",async()=>(await dbQuery(CLOUD_DB,
      "SELECT FROM shift_history WHERE evidence->>'reference_type'='store_work'")).rowCount===7);
  });

  it("pairs an independent manager counter and reserves a second drawer",async()=>{
    const {lan,lanToken}=stage5;
    const terminal=await lan("POST","/api/terminals",{name:"Stage 10 counter B"},lanToken);
    assert.equal(terminal.status,201,JSON.stringify(terminal.json));
    const terminalId=terminal.json.data.id;
    assert.notEqual(terminalId,lanTerminalId);
    const invitation=await lan("POST","/api/devices/issue",{kind:"station",terminalId},lanToken);
    assert.equal(invitation.status,200);
    const station=await lan("POST","/api/devices/station",
      {businessId,locationId,code:invitation.json.data.code,terminalId},lanToken);
    assert.equal(station.status,200);
    assert.ok(station.cookie && station.cookie!==stationCookie);
    counterB={Authorization:"Bearer "+lanToken,Cookie:station.cookie,"X-Terminal-Id":String(terminalId)};
    const other=await cloudApi("POST","/api/registers",{name:"Stage 10 drawer B"});
    assert.equal(other.status,201,JSON.stringify(other.json));
    otherRegister=other.json.data.id;
    await waitFor("second drawer",async()=>(await dbQuery(LAN_DB,"SELECT FROM registers WHERE id=$1",[otherRegister])).rowCount===1);
  });

  let staffToken="";
  it("limits an assigned cashier and binds an independent approval to each actual offline payment",async()=>{
    const {lan,lanToken}=stage5;
    const path="/api/sales/store-work",reviewPath="/api/sales/store-team";
    const headers={"X-Location-Id":String(locationId)};
    const create=(body:object)=>cloudApi("POST",path,body,headers);
    const debt=(await dbQuery(CLOUD_DB,"SELECT id FROM sales WHERE invoice_number='DUE-QA'")).rows[0].id;
    const bill=(await dbQuery(CLOUD_DB,"SELECT id FROM purchases WHERE purchase_order_number='QA-PAID'")).rows[0].id;
    const team={employee:salesUserId,each:8,daily:18,threshold:6,repeat:true,renewDays:1};
    const first={id:crypto.randomUUID(),kind:"collection",target:debt,amount:12,flexible:true,confirm:true,team};
    assert.equal((await create(first)).status,409,"cashier cannot collect by default");
    const grant="SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.business_id=$1 AND r.slug='cashier' AND p.key IN ('customers.edit','customers.view_ledger','suppliers.edit','suppliers.view_ledger','inventory.adjust')";
    await dbQuery(CLOUD_DB,"INSERT INTO role_permissions(role_id,permission_id) "+grant+" ON CONFLICT DO NOTHING",[businessId]);
    await waitFor("employee permissions",async()=>
      (await dbQuery(LAN_DB,"SELECT FROM roles r JOIN role_permissions rp ON rp.role_id=r.id JOIN permissions p ON p.id=rp.permission_id WHERE r.slug='cashier' AND p.key='customers.edit'")).rowCount===1);
    const email=(await dbQuery(CLOUD_DB,"SELECT email FROM users WHERE id=$1",[salesUserId])).rows[0].email;
    const ticket=await cloudApi("POST","/api/devices/issue",{kind:"staff",email});
    const password="cashier-local-test-password";
    assert.equal((await lan("POST","/api/devices/staff",{email,password,code:ticket.json.data.code})).status,200);
    const login=await lan("POST","/api/auth/login",{email,password});
    assert.equal(login.status,200);
    staffToken=login.json.accessToken;
    const call=(body:object)=>lan("POST",path,body,staffToken);
    const limit=(ceiling:number)=>cloudApi("POST",reviewPath,{action:"budget",ceiling,confirm:true},headers);
    assert.equal((await limit(11)).status,200);
    assert.equal((await create(first)).status,409,"branch cap");
    assert.equal((await limit(30)).status,200);
    const created=await create(first);
    assert.equal(created.status,200,JSON.stringify(created.json));
    assert.equal((await limit(10)).status,409,"cannot revoke committed headroom");
    const second={...first,id:crypto.randomUUID(),kind:"supplier",target:bill,amount:7};
    assert.equal((await create(second)).status,409,"daily limit reserves outstanding work");
    const competing=await Promise.all([create({...second,amount:6}),create({...second,id:crypto.randomUUID(),amount:6})]);
    assert.deepEqual(competing.map(r=>r.status).sort(),[200,409],"one reservation for the same remaining bill and daily limit");
    const count={...first,id:crypto.randomUUID(),kind:"count",target:variantId,amount:1,team:{...team,repeat:false,renewDays:0}};
    assert.equal((await create(count)).status,200);
    await waitFor("delegated tasks",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_work WHERE actor=$1",[salesUserId])).rowCount===3);
    const list=async()=> (await lan("GET",path,undefined,staffToken)).json.data.rows;
    const rows=await list();
    assert.equal(rows.length,3);
    const opened=await lan("POST","/api/registers/"+registerId+"/open",{openingCash:20},staffToken);
    assert.equal(opened.status,201,JSON.stringify(opened.json));
    stopServer(cloudProc);cloudProc=null;
    try{
      await waitFor("offline staff",async()=>!await serverUp(CLOUD_PORT),15000);
      const request=(row:any,amount:number)=>({id:row.id,event:crypto.randomUUID(),digest:row.digest,action:"completed",
        amount:row.terms.amount,confirm:true,instruction:{type:row.kind,amount,approved:true}});
      const sale=rows.find((r:any)=>r.kind==="collection");
      assert.equal((await call(request(sale,9))).status,409);
      const expired=request(sale,8);
      assert.equal((await call(expired)).json.data.action,"pending");
      await dbQuery(LAN_DB,"UPDATE store_reviews SET expires_at=now()-interval '1 second' WHERE event=$1",[expired.event]);
      assert.equal((await lan("POST",reviewPath,{action:"approve",id:expired.event,confirm:true},lanToken)).status,403);
      assert.equal((await call(expired)).status,409);
      const input=request(sale,7);
      const pending=await call(input);
      assert.equal(pending.json?.data?.action,"pending",JSON.stringify(pending.json));
      const approve=(event:string,token:string|Record<string,string>=counterB)=>lan("POST",reviewPath,{action:"approve",id:event,confirm:true},token);
      assert.equal((await approve(input.event,staffToken)).status,403);
      const approvals=await lan("GET",reviewPath,undefined,lanToken);
      assert.equal(approvals.json.data.reviews[0].instruction.amount,7);
      assert.equal((await approve(input.event)).status,200);
      assert.equal((await approve(input.event)).status,403);
      assert.equal((await call({...input,instruction:{...input.instruction,amount:8}})).status,409);
      assert.equal((await call({...input,instruction:{...input.instruction,amount:5}})).status,409);
      const otherCounter=await lan("POST",path,input,{...counterB,Authorization:"Bearer "+staffToken});
      assert.equal(otherCounter.status,409,"approval requires the original open drawer and counter");
      // Force process termination after approval, before any cash movement.
      stopServer(lanProc);lanProc=null;
      await waitFor("LAN stopped after approval",async()=>!await serverUp(LAN_PORT),15000);
      assert.equal((await dbQuery(LAN_DB,"SELECT FROM register_transactions WHERE client_op_id=$1",[input.event])).rowCount,0);
      lanProc=spawnServer(lanEnv,openSync(LAN_LOG,"a"),true);
      await ready();
      const paid=await Promise.all([call(input),call(input)]);
      assert.deepEqual(paid.map(x=>x.json?.data?.replay).sort(),[false,true]);
      const remainder=(await list()).find((r:any)=>r.id===input.event);
      assert.equal(remainder.terms.amount,5);
      assert.equal(remainder.terms.allowance.balance,10.75);
      const concurrent=await Promise.all([call(request(remainder,5)),call(request(remainder,5))]);
      assert.deepEqual(concurrent.map(x=>x.status).sort(),[200,409]);
      const supplier=request(rows.find((r:any)=>r.kind==="supplier"),2);
      assert.equal((await call(supplier)).status,200);
      const rest=(await list()).find((r:any)=>r.id===supplier.event);
      assert.equal((await call(request(rest,4))).status,200);
      const statement=await lan("GET",path+"?statement="+first.id,undefined,staffToken);
      assert.equal(statement.status,200);
      assert.deepEqual(statement.json.data.map((r:any)=>Number(r.amount)),[7,5]);
      const gain={...request(rows.find((r:any)=>r.kind==="count"),1),instruction:{type:"count",approved:true,expected:0,observed:1,recount:1,reason:"found"}};
      const proposed=await call(gain);
      assert.equal(proposed.json?.data?.action,"pending",JSON.stringify(proposed.json));
      assert.equal((await approve(gain.event)).status,200);
      assert.equal((await call(gain)).status,200);
      const closed=await lan("POST","/api/sessions/"+opened.json.data.id+"/close",{countedCash:26},staffToken);
      assert.equal(closed.status,200,JSON.stringify(closed.json));
      assert.equal(Number((await dbQuery(LAN_DB,"SELECT expected_cash FROM register_sessions WHERE id=$1",[opened.json.data.id])).rows[0].expected_cash),26);
    }finally{
      cloudProc=spawnServer({...process.env,PORT:String(CLOUD_PORT),DATABASE_URL:CLOUD_URL,AUTH_JWT_SECRET:JWT,
        JOBS_ENABLED:"false",AUTH_RATE_LIMIT_MAX:"10000",EZPOS_SYNC_ENABLED:"false",EZPOS_ENROLLMENT_ENABLED:"true"},openSync(CLOUD_LOG,"a"));
      await waitFor("employee work receiver restored",()=>serverUp(CLOUD_PORT),60000);
    }
    await waitFor("employee decisions",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_delivery s JOIN store_work w USING(id) WHERE w.actor=$1 AND s.confirmed_at IS NOT NULL",[salesUserId])).rowCount===5);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM sales WHERE id=$1 AND due_amount=5.75",[debt])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM purchases WHERE id=$1 AND due_amount=5",[bill])).rowCount,1);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM store_decisions WHERE review IS NOT NULL")).rowCount,2);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM journal_entries WHERE source_type='store_found' AND status='posted'")).rowCount,1);
    // Simulate a scheduled refresh, still blocked by the daily allocation.
    await dbQuery(CLOUD_DB,"UPDATE store_rules SET next_check=now() WHERE id=$1",[first.id]);
    await waitFor("daily renewal refusal",async()=>(await dbQuery(CLOUD_DB,"SELECT FROM store_rules WHERE id=$1 AND last_result='review'",[first.id])).rowCount===1);
    assert.equal((await cloudApi("POST",reviewPath,{id:first.id,action:"stop",confirm:true},headers)).status,200);
    await waitFor("stop propagated",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_rule_stops WHERE id=$1",[first.id])).rowCount===1);
  });

  it("repairs a lost payment receipt after the retry ceiling without moving cash again",async()=>{
    const decision=(await dbQuery(LAN_DB,`SELECT d.id,d.event,s.remote_posting FROM store_decisions d
      JOIN store_delivery s USING(id) JOIN store_work w USING(id)
      WHERE w.kind='collection' AND d.review IS NOT NULL AND s.confirmed_at IS NOT NULL`)).rows[0];
    assert.ok(decision?.remote_posting);
    const snapshot=async()=>Promise.all([LAN_DB,CLOUD_DB].map(async db=>(await dbQuery(db,
      "SELECT (SELECT count(*) FROM register_transactions) movements,(SELECT count(*) FROM journal_entries) journals,(SELECT count(*) FROM store_decisions) decisions")).rows));
    const before=await snapshot();
    await dbQuery(LAN_DB,`UPDATE store_delivery SET confirmed_at=NULL,remote_posting=NULL,
      attempts=10,needs_review=true,next_attempt=now() WHERE id=$1`,[decision.id]);
    await waitFor("read-only receipt reconciliation",async()=>(await dbQuery(LAN_DB,`SELECT FROM store_delivery
      WHERE id=$1 AND remote_posting=$2 AND confirmed_at IS NOT NULL AND NOT needs_review AND attempts=10`,
      [decision.id,decision.remote_posting])).rowCount===1);
    assert.deepEqual(await snapshot(),before);
  });

  it("renews released limits, stops unused authority and records two-line dispatch and receiving once",async()=>{
    const {lan,lanToken}=stage5;
    const path="/api/sales/store-work";
    const headers={"X-Location-Id":String(locationId)};
    const create=(body:object)=>cloudApi("POST",path,body,headers);
    const send=(data:object)=>lan("POST",path,data,lanToken);
    const destination=(await dbQuery(CLOUD_DB,"SELECT id FROM locations WHERE name='QA source'")).rows[0].id;
    const category=(await dbQuery(CLOUD_DB,"SELECT id FROM expense_categories WHERE category_name='QA travel'")).rows[0].id;
    const rule=crypto.randomUUID();
    const grant=await create({id:rule,kind:"spend",target:category,amount:10,confirm:true,flexible:true,
      team:{employee:ownerUserId,each:10,daily:20,threshold:6,repeat:false,renewDays:1}});
    assert.equal(grant.status,200,JSON.stringify(grant.json));
    await waitFor("rule downloaded",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_work WHERE id=$1",[rule])).rowCount===1);
    const digest=(await dbQuery(LAN_DB,"SELECT digest FROM store_work WHERE id=$1",[rule])).rows[0].digest;
    assert.equal((await send({id:rule,event:crypto.randomUUID(),digest,amount:10,confirm:true,action:"released"})).status,200);
    await waitFor("rule released",async()=>(await dbQuery(CLOUD_DB,"SELECT FROM store_decisions WHERE id=$1",[rule])).rowCount===1);
    const period=(await dbQuery(CLOUD_DB,"SELECT id,current_period_end FROM subscriptions WHERE business_id=$1 AND status='trialing'",[businessId])).rows[0];
    try{
      await dbQuery(CLOUD_DB,"UPDATE subscriptions SET current_period_end=now()-interval '1 second' WHERE id=$1",[period.id]);
      await dbQuery(CLOUD_DB,"UPDATE store_rules SET next_check=now() WHERE id=$1",[rule]);
      await waitFor("expired subscription blocks renewal",async()=>(await dbQuery(CLOUD_DB,
        "SELECT FROM store_rules WHERE id=$1 AND last_result='review'",[rule])).rowCount===1);
      assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM store_work WHERE terms->'team'->>'rule'=$1",[rule])).rowCount,1);
    }finally{
      await dbQuery(CLOUD_DB,"UPDATE subscriptions SET current_period_end=$1 WHERE id=$2",[period.current_period_end,period.id]);
    }
    await dbQuery(CLOUD_DB,"UPDATE store_rules SET next_check=now() WHERE id=$1",[rule]);
    await waitFor("renewed rule downloaded",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_work WHERE terms->'team'->>'rule'=$1",[rule])).rowCount===2);
    assert.equal((await cloudApi("POST","/api/sales/store-team",{id:rule,action:"stop",confirm:true},headers)).status,200);
    await waitFor("stopped rule released",async()=>(await dbQuery(CLOUD_DB,"SELECT FROM store_work JOIN store_decisions USING(id) WHERE terms->'team'->>'rule'=$1 AND action='released'",[rule])).rowCount===2);
    const outbound=await cloudApi("POST","/api/stock-transfers",{fromLocationId:locationId,toLocationId:destination,
      items:[{variantId,quantity:1},{variantId:overrideVariantId,quantity:1}]},headers);
    assert.equal(outbound.status,201,JSON.stringify(outbound.json));
    const out=outbound.json.data.id;
    const authorized=await cloudApi("POST","/api/stock-transfers/"+out+"/authorize",{},headers);
    assert.equal(authorized.status,200,JSON.stringify(authorized.json));
    const incoming=(await dbQuery(CLOUD_DB,`INSERT INTO stock_transfers(business_id,to_location_id,from_location_id,transfer_number,status,shipped_at)
      VALUES($1,$2,$3,'QA-INCOMING','shipped',now()) RETURNING id`,[businessId,locationId,destination])).rows[0].id;
    for(const variant of [variantId,overrideVariantId])await dbQuery(CLOUD_DB,`INSERT INTO stock_transfer_items(business_id,transfer_id,variant_id,quantity,quantity_shipped,unit_cost)
      VALUES($1,$2,$3,1,1,40)`,[businessId,incoming,variant]);
    const opened=await lan("POST","/api/registers/"+registerId+"/open",{openingCash:40},lanToken);
    assert.equal(opened.status,201,JSON.stringify(opened.json));
    const serial=(await dbQuery(CLOUD_DB,"SELECT variant_id FROM serial_numbers WHERE serial_number='QA-091'")).rows[0].variant_id;
    const stock=crypto.randomUUID();
    const stockGrant=await create({id:stock,kind:"count",target:serial,amount:2,confirm:true,flexible:true,
      team:{employee:ownerUserId,each:2,daily:20,threshold:2,repeat:false,renewDays:0}});
    assert.equal(stockGrant.status,200,JSON.stringify(stockGrant.json));
    await assert.rejects(dbQuery(CLOUD_DB,"UPDATE serial_numbers SET status='lost' WHERE serial_number='QA-091'"),/reserved for branch count/);
    await waitFor("serial task",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_work WHERE id=$1",[stock])).rowCount===1);
    const job=(await dbQuery(LAN_DB,"SELECT digest FROM store_work WHERE id=$1",[stock])).rows[0];
    const serialLoss={id:stock,digest:job.digest,event:crypto.randomUUID(),action:"completed",amount:2,confirm:true,
      instruction:{type:"count",reason:"damage",approved:true,expected:2,observed:1,recount:1,serials:["QA-091"]}};
    assert.equal((await send({...serialLoss,instruction:{...serialLoss.instruction,serials:["UNKNOWN"]}})).status,409);
    const lost=await send(serialLoss);
    assert.equal(lost.status,200,JSON.stringify(lost.json));
    await waitFor("serial posted",async()=>(await dbQuery(CLOUD_DB,"SELECT FROM serial_numbers WHERE serial_number='QA-091' AND status='damaged'")).rowCount===1);
    for(const [target,shipment] of [[out,"out"],[incoming,"in"]]){
      const data={id:crypto.randomUUID(),kind:"transfer",target,shipment,amount:2,confirm:true};
      assert.equal((await create({...data,amount:1})).status,409);
      const created=await create(data);
      assert.equal(created.status,200,JSON.stringify(created.json));
      assert.equal(created.json.data.terms.manifest.lines.length,2);
      await waitFor("shipment available",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_work WHERE id=$1",[data.id])).rowCount===1);
      const row=(await dbQuery(LAN_DB,"SELECT digest FROM store_work WHERE id=$1",[data.id])).rows[0];
      const commit={id:data.id,digest:row.digest,event:crypto.randomUUID(),action:"completed",amount:2,confirm:true};
      assert.equal((await send(commit)).status,200);
      assert.equal((await send(commit)).json.data.replay,true);
      await waitFor("shipment confirmed",async()=>(await dbQuery(LAN_DB,"SELECT FROM store_delivery WHERE id=$1 AND confirmed_at IS NOT NULL",[data.id])).rowCount===1);
    }
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM stock_transfer_items WHERE transfer_id=$1 AND quantity_shipped=1",[out])).rowCount,2);
    assert.equal((await dbQuery(CLOUD_DB,"SELECT FROM stock_transfer_items WHERE transfer_id=$1 AND quantity_received=1",[incoming])).rowCount,2);
    assert.equal((await lan("POST","/api/sessions/"+opened.json.data.id+"/close",{countedCash:40},lanToken)).status,200);
  });

  it("runs competing offline checkouts, recovers after a forced stop and drains the same receipts",async()=>{
    const {lan,lanToken}=stage5;
    const operators=[staffToken,counterB];
    const drawers=[registerId,otherRegister];
    const post=(index:number,path:string,body:object)=>lan("POST",path,body,operators[index]);
    const sessions:number[]=[];
    const balances=[10,10];
    const sample:number[]=[];
    const keys:string[]=[];
    const amount=100;
    const sale=(index:number,key:string)=>post(index,"/api/sales",{
      saleDate:new Date().toISOString(),customerId:null,payments:[{method:"cash",amount,tendered:amount}],
      discount:null,vatPercent:0,idempotencyKey:key,
      items:[{variantId:loadVariant,quantity:1,unitPrice:amount,discount:null}]
    });
    for(const [i,drawer] of drawers.entries()){
      const opened=await post(i,"/api/registers/"+drawer+"/open",{openingCash:10});
      assert.equal(opened.status,201,JSON.stringify(opened.json));
      sessions.push(opened.json.data.id);
    }
    const receipts=async(db:string)=> (await dbQuery(db,
      // Each database owns its sales row. Both must retain the same immutable origin and commercial digest.
      `SELECT s.idempotency_key,r.origin_uuid,r.digest,s.cashier_user_id,r.counter_id,r.shift_id,s.final_total
       FROM sales s JOIN accepted_receipts r ON r.sale_id=s.id AND r.business_id=s.business_id
       WHERE s.idempotency_key LIKE 'step10-%' ORDER BY s.idempotency_key`)).rows;
    const remaining=async(db:string)=>Number((await dbQuery(db,"SELECT remaining FROM store_budget WHERE variant_id=$1",[loadVariant])).rows[0]?.remaining);
    assert.equal(await remaining(LAN_DB),volume+1);
    stopServer(cloudProc);cloudProc=null;
    try{
      await waitFor("checkouts isolated",async()=>!await serverUp(CLOUD_PORT),15000);
      const start=performance.now();
      // One request in flight per till. This models two independently operating cashiers.
      await Promise.all(operators.map(async(_,index)=>{
        for(let n=index;n<volume;n+=2){
          const key="step10-"+n;
          const t=performance.now();
          const result=await sale(index,key);
          sample.push(performance.now()-t);
          assert.equal(result.status,201,"counter "+index+" sale "+n+" "+JSON.stringify(result.json?.message));
          keys.push(key);
          balances[index]!+=amount;
        }
      }));
      sample.sort((a,b)=>a-b);
      const latency=(q:number)=>Math.ceil(sample[Math.ceil(sample.length*q)-1]!);
      console.log("[step10] LAN",JSON.stringify({sales:sample.length,elapsedMs:Math.ceil(performance.now()-start),
        p50:latency(.5),p95:latency(.95),p99:latency(.99)}));
      assert.equal(await remaining(LAN_DB),1);
      const race=await Promise.all([sale(0,"step10-last-a"),sale(1,"step10-last-b")]);
      assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);
      const winner=race.findIndex(r=>r.status===201);
      keys.push(winner?"step10-last-b":"step10-last-a");
      balances[winner]!+=amount;
      assert.equal(await remaining(LAN_DB),0);
      const recorded=await receipts(LAN_DB);
      assert.deepEqual(recorded.map(r=>r.idempotency_key),keys.sort());
      assert.equal((await receipts(CLOUD_DB)).length,0);
      for(const [i,session] of sessions.entries()){
        const close=await post(i,"/api/sessions/"+session+"/close",{countedCash:balances[i]});
        assert.equal(close.status,200,JSON.stringify(close.json));
        assert.equal((await dbQuery(LAN_DB,"SELECT FROM register_sessions WHERE id=$1 AND counted_cash=expected_cash AND counted_cash=$2",
          [session,balances[i]])).rowCount,1);
      }
      stopServer(lanProc);lanProc=null;
      await waitFor("stopped LAN",async()=>!await serverUp(LAN_PORT),15000);
      // Age the store verification in the disposable DB without changing the system clock.
      await dbQuery(LAN_DB,"UPDATE store_runtime SET verified_at=now()-interval '25 hours' WHERE singleton");
      lanProc=spawnServer(lanEnv,openSync(LAN_LOG,"a"),true);
      await waitFor("expired offline window",async()=>{
        try{return (await fetch("http://127.0.0.1:"+LAN_PORT+"/healthz")).status===503;}catch{return false;}
      },60000);
      assert.equal((await lan("POST","/api/sales",{},lanToken)).status,503);
      assert.deepEqual(await receipts(LAN_DB),recorded);
    }finally{
      cloudProc=spawnServer({...process.env,PORT:String(CLOUD_PORT),DATABASE_URL:CLOUD_URL,AUTH_JWT_SECRET:JWT,
        JOBS_ENABLED:"false",AUTH_RATE_LIMIT_MAX:"10000",EZPOS_SYNC_ENABLED:"false",EZPOS_ENROLLMENT_ENABLED:"true"},openSync(CLOUD_LOG,"a"));
      await waitFor("cloud returns",()=>serverUp(CLOUD_PORT),60000);
    }
    const draining=performance.now();
    await waitFor("restore all queued checkouts",async()=>(await dbQuery(LAN_DB,
      "SELECT FROM sales WHERE idempotency_key LIKE 'step10-%' AND synced_at IS NOT NULL")).rowCount===volume+1,Math.max(90000,volume*600));
    await ready();
    console.log("[step10] backlog confirmed in ms",Math.ceil(performance.now()-draining));
    assert.deepEqual(await receipts(CLOUD_DB),await receipts(LAN_DB));
    // Cash outcomes use one request per hold and share a 240/minute terminal
    // quota with the other streams. Allow for a partially spent first window,
    // but fail a stalled queue even when the overall volume budget is large.
    const remainingHolds = async () => (await dbQuery(LAN_DB,
      "SELECT count(*)::int AS n FROM cash_holds h LEFT JOIN cash_delivery d USING(origin) WHERE d.confirmed_at IS NULL",
    )).rows[0].n as number;
    const startedHolds = performance.now();
    const initialHolds = await remainingHolds();
    const budgetMs = Math.max(180_000, (1 + Math.ceil(initialHolds / 200)) * 60_000);
    let lowest = initialHolds;
    let lastProgress = startedHolds;
    await waitFor("all return holds settled", async () => {
      const pending = await remainingHolds();
      if (pending < lowest) {
        lowest = pending;
        lastProgress = performance.now();
      }
      assert.ok(performance.now() - lastProgress < 120_000, `Cash delivery stalled with ${pending} holds`);
      return pending === 0;
    }, budgetMs);
    console.log("[step10] cash holds settled", JSON.stringify({
      initialHolds, elapsedMs: Math.ceil(performance.now() - startedHolds), budgetMs,
    }));
    await waitFor("all shift records confirmed",async()=>(await dbQuery(LAN_DB,
      "SELECT FROM shift_history h LEFT JOIN shift_delivery d USING(event_id) WHERE d.event_id IS NULL")).rowCount===0,120000);
    const report=await lan("GET","/api/sync/review",undefined,lanToken);
    assert.equal(report.status,200,JSON.stringify(report.json?.message));
    assert.ok(report.json.data.health.verified);
    assert.equal(Number(report.json.data.health.sales),0);
    assert.equal(Number(report.json.data.health.movements),0);
    assert.equal(Number(report.json.data.health.payouts),0);
    assert.equal((await cloudApi("GET","/api/sync/fleet",undefined,{"X-Location-Id":String(locationId)})).status,200);
    assert.equal(await remaining(CLOUD_DB),0);
    assert.equal(await remaining(LAN_DB),0);
  });

  it("removes stale cashier permissions and invalidates the session on reconnect", async () => {
    const { lan } = stage5;
    const email = (await dbQuery(CLOUD_DB,"SELECT email FROM users WHERE id=$1",[salesUserId])).rows[0].email;
    const password = "cashier-local-test-password";
    const login={json:{accessToken:staffToken}};
    const check = () => lan("GET","/api/auth/me",undefined,login.json.accessToken);
    assert.equal((await check()).status,200);
    const link = "FROM role_permissions WHERE role_id IN (SELECT id FROM roles WHERE business_id=$1 AND slug='cashier') AND permission_id IN (SELECT id FROM permissions WHERE key='pos.view')";
    stopServer(cloudProc);cloudProc=null;
    try{
      await waitFor("disconnected during role change",async()=>!await serverUp(CLOUD_PORT),15000);
      assert.ok((await dbQuery(CLOUD_DB,"DELETE "+link+" RETURNING role_id",[businessId])).rows.length);
      assert.equal((await check()).status,200,"LAN still has the last verified role before reconnect");
    }finally{
      cloudProc=spawnServer({...process.env,PORT:String(CLOUD_PORT),DATABASE_URL:CLOUD_URL,AUTH_JWT_SECRET:JWT,
        JOBS_ENABLED:"false",AUTH_RATE_LIMIT_MAX:"10000",EZPOS_SYNC_ENABLED:"false",EZPOS_ENROLLMENT_ENABLED:"true"},openSync(CLOUD_LOG,"a"));
      await waitFor("cloud with updated roles",()=>serverUp(CLOUD_PORT),60000);
    }
    await waitFor("permission removal", async () =>
      !(await dbQuery(LAN_DB,"SELECT 1 "+link,[businessId])).rows.length);
    assert.equal((await check()).status,401);
    assert.equal((await lan("POST","/api/auth/login",{email,password})).status,401);
  });

  it("expires local access without discarding receipts", async () => {
    const { lan, lanToken } = stage5;
    const receipts = async () => (await dbQuery(LAN_DB,"SELECT id FROM sales ORDER BY id",[])).rows;
    const before = await receipts();
    assert.ok(before.length > 0);
    await dbQuery(LAN_DB,"UPDATE store_access SET expires_at=now()-interval '1 minute' WHERE user_id=$1",[ownerUserId]);
    assert.equal((await lan("GET","/api/auth/me",undefined,lanToken)).status,401);
    assert.equal((await lan("POST","/api/auth/refresh",undefined,{Cookie:ownerRefresh})).status,401);
    assert.deepEqual(await receipts(),before);
  });

  it("moves a running store to recovery after cloud revocation and retains its queue", async () => {
    const {lan,lanToken} = stage5;
    const result = await cloudApi("POST","/api/devices/revoke",{kind:"server",terminalId:agentTerminalId});
    assert.equal(result.status,200);
    await waitFor("revoked store in recovery", async () => (await lan("GET","/healthz")).status === 503);
    await dbQuery(LAN_DB,"UPDATE sales SET synced_at=NULL WHERE id=(SELECT max(id) FROM sales)",[]);
    assert.equal((await lan("POST","/api/sales",{},lanToken)).status,503);
    assert.ok((await dbQuery(LAN_DB,"SELECT id FROM sales WHERE synced_at IS NULL",[])).rows.length);
    await waitFor("paused credentials",async()=>!!(await dbQuery(LAN_DB,"SELECT FROM sync_delivery WHERE mode='paused'")).rowCount);
  });

  it("two shop databases reuse a customer number and retain distinct cloud and shop receipts",async()=>{
    const first=(await dbQuery(LAN_DB,`SELECT c.id,c.client_uuid,s.sync_uuid,s.invoice_number FROM customers c
      JOIN sales s ON s.customer_id=c.id WHERE c.name='Offline buyer'`)).rows[0];
    assert.equal(first.id,50000);
    const branch=(await dbQuery(CLOUD_DB,"INSERT INTO locations(business_id,name) VALUES($1,'Phase 5 second shop') RETURNING id",[businessId])).rows[0].id;
    const headers={"X-Location-Id":String(branch)};
    await dbQuery(CLOUD_DB,`INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity,reserved_quantity)
      VALUES($1,$2,$3,5,0)`,[businessId,branch,loadVariant]);
    await dbQuery(CLOUD_DB,`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,
      purchase_price,quantity_received,quantity_remaining)
      VALUES($1,$2,$3,'second-shop-opening',40,5,5)`,[businessId,branch,loadVariant]);
    const seed=async (name:string,weight:boolean)=>{
      const {rows:[p]}=await dbQuery(CLOUD_DB,`INSERT INTO products(business_id,name,status,unit_id,tracking_type,product_type)
        VALUES($1,$2,'active',$3,'none','physical') RETURNING id`,[businessId,name,unitId]);
      const {rows:[v]}=await dbQuery(CLOUD_DB,`INSERT INTO product_variants(business_id,product_id,sku,selling_price,status,sold_by_weight)
        VALUES($1,$2,$3,100,'active',$4) RETURNING id`,[businessId,p.id,name,weight]);
      await dbQuery(CLOUD_DB,`INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity,reserved_quantity)
        VALUES($1,$2,$3,60,0)`,[businessId,branch,v.id]);
      await dbQuery(CLOUD_DB,`INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,
        purchase_price,quantity_received,quantity_remaining) VALUES($1,$2,$3,$4,40,60,60)`,[businessId,branch,v.id,name]);
      return v.id as number;
    };
    const pieces=await seed("P06-PIECES",false);
    const weight=await seed("P06-WEIGHT",true);
    const box=(await dbQuery(CLOUD_DB,`WITH u AS (INSERT INTO units(business_id,name,abbreviation)
      VALUES($1,'Phase 6 box','bx6') RETURNING id)
      INSERT INTO product_unit_conversions(business_id,product_id,variant_id,unit_id,conversion_factor,sale_price)
      SELECT $1,v.product_id,v.id,u.id,12,1200 FROM product_variants v CROSS JOIN u WHERE v.id=$2 RETURNING id`,
      [businessId,pieces])).rows[0].id;
    const invite=await cloudApi("POST","/api/devices/issue",{kind:"server",budgetPercent:50},headers);
    assert.equal(invite.status,200,JSON.stringify(invite.json));
    // Simulate a second machine only in the isolated fixture. The cloud still
    // verifies the one-time code and issues its own independent credential.
    const assignment=await cloudApi("POST","/api/devices/server",{kind:"server",businessId,locationId:branch,
      code:invite.json.data.code,machineId:crypto.randomUUID()},headers);
    assert.equal(assignment.status,200);
    const fingerprint=(await dbQuery(SECOND_DB,"SELECT fingerprint FROM store_runtime")).rows[0].fingerprint;
    const origin=lanEnv.EZPOS_SYNC_CLOUD_URL;
    const id={...assignment.json.data,origin,fingerprint};
    const secondEnv={...lanEnv,PORT:"3201",DATABASE_URL:urlFor(SECOND_DB),EZPOS_DATABASE_FINGERPRINT:fingerprint};
    const sealed=execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",`
      import {seal} from "./src/store/machine.ts";
      import {readFileSync} from "node:fs";
      process.stdout.write(seal(JSON.parse(readFileSync(0,"utf8"))));
    `],{cwd:BACKEND_DIR,env:secondEnv,input:JSON.stringify(id),encoding:"utf8",timeout:30000});
    await dbQuery(SECOND_DB,`UPDATE store_runtime SET profile='store',business_id=$1,location_id=$2,agent_id=$3,
      origin=$4,generation=$5,machine_id=$6,credential=$7,valid_until=$8,recovery=true WHERE singleton`,
      [businessId,branch,id.terminalId,origin,id.generation,id.machineId,sealed,id.expiresAt]);
    const host="http://127.0.0.1:3201";
    assert.equal(await serverUp(3201),false);
    const second=spawnServer(secondEnv,openSync(LAN_LOG+".second","w"),true);
    try {
      await waitFor("verified second shop",async()=>fetch(host+"/healthz").then(res=>res.ok,()=>false));
      const session:Record<string,string>={"Content-Type":"application/json",...headers,"X-Business-Id":String(businessId)};
      const post=async (path:string,body:unknown)=>{
        const response=await fetch(host+"/api/"+path,{method:"POST",headers:session,body:JSON.stringify(body)});
        const json=await response.json() as any;
        assert.ok(response.ok,path+" "+response.status+" "+(json.message??""));
        const cookie=response.headers.get("set-cookie")?.split(";")[0];
        if(cookie && path==="devices/station") session.Cookie=cookie;
        return json;
      };
      const email=(await cloudApi("GET","/api/auth/me")).json.user.email;
      const staff=await cloudApi("POST","/api/devices/issue",{kind:"staff",email},headers);
      assert.equal(staff.status,200,JSON.stringify(staff.json));
      const login={email,password:"second-store-only-password"};
      await post("devices/staff",{...login,code:staff.json.data.code});
      session.Authorization="Bearer "+(await post("auth/login",login)).accessToken;
      const terminalId=(await post("terminals",{name:"Shop B"})).data.id;
      const code=(await post("devices/issue",{kind:"station",terminalId})).data.code;
      await post("devices/station",{terminalId,code,businessId,locationId:branch});
      session["X-Terminal-Id"]=String(terminalId);
      await dbQuery(SECOND_DB,"SELECT setval(pg_get_serial_sequence('customers','id'),$1,true)",[first.id-1]);
      const buyer=await post("customers",{name:"Second shop buyer",phone:"1722012399"});
      assert.equal(buyer.id,first.id);
      assert.notEqual(buyer.clientUuid,first.client_uuid);
      const key=crypto.randomUUID();
      await post("sales",{saleDate:new Date().toISOString(),customerId:buyer.id,discount:null,vatPercent:0,
        payments:[{method:"cash",amount:100,tendered:100}],idempotencyKey:key,
        items:[{variantId:loadVariant,quantity:1,unitPrice:100,discount:null}]});
      await waitFor("second customer and sale acknowledged",async()=>!!(await dbQuery(SECOND_DB,
        "SELECT FROM sales WHERE idempotency_key=$1 AND synced_at IS NOT NULL",[key])).rowCount);
      const local=(await dbQuery(SECOND_DB,"SELECT sync_uuid,invoice_number FROM sales WHERE idempotency_key=$1",[key])).rows[0];
      for(const [shop,record,uuid] of [[locationId,first,first.client_uuid],[branch,local,buyer.clientUuid]] as const) {
        const cloud=await dbQuery(CLOUD_DB,`SELECT c.client_uuid,s.location_id,r.store_invoice,
            s.invoice_number,i.receipt FROM sync_inbox i JOIN sales s ON s.id=(i.receipt->>'remoteId')::int
            JOIN customers c ON c.id=s.customer_id JOIN accepted_receipts r ON r.sale_id=s.id
            WHERE i.kind='sale' AND i.entity_id=$1 AND r.origin_uuid=$1`,[record.sync_uuid]);
        assert.equal(cloud.rowCount,1);
        const row=cloud.rows[0];
        assert.equal(row.location_id,shop);
        assert.equal(row.client_uuid,uuid);
        assert.equal(row.store_invoice,record.invoice_number);
        assert.equal(row.receipt.reference,record.invoice_number);
        assert.equal(row.receipt.invoiceNumber,row.invoice_number);
      }
      // Reconcile the same base units and cost on both ledgers. Only the
      // connected cloud has authority to accept the mixed cash/due basket.
      const basket={saleDate:new Date().toISOString(),customerId:buyer.id,discount:null,vatPercent:0,
        idempotencyKey:crypto.randomUUID(),payments:[{method:"cash",amount:1512.5,tendered:1512.5}],
        items:[{variantId:pieces,quantity:1,unitPrice:1200,uomConversionId:box,discount:null},
          {variantId:pieces,quantity:2,unitPrice:100,discount:null},
          {variantId:weight,quantity:1.125,unitPrice:100,discount:null}]};
      await post("sales",basket);
      await waitFor("box and weighted checkout replicated",async()=>!!(await dbQuery(SECOND_DB,
        "SELECT FROM sales WHERE idempotency_key=$1 AND synced_at IS NOT NULL",[basket.idempotencyKey])).rowCount);
      const totals=async(database:string,key:string)=>(await dbQuery(database,`SELECT
        s.final_total::float8 revenue,s.due_amount::float8 due,
        (SELECT sum(amount)::float8 FROM sale_payments WHERE sale_id=s.id AND payment_method='cash') cash,
        sum(i.cost_at_sale*i.quantity)::float8 AS cost,(s.final_total-sum(i.cost_at_sale*i.quantity))::float8 AS margin,
        sum(i.quantity) FILTER(WHERE i.variant_id=$2) AS pieces,sum(i.quantity) FILTER(WHERE i.variant_id=$3) AS weight
        FROM sales s JOIN sale_items i ON i.sale_id=s.id WHERE s.idempotency_key=$1 GROUP BY s.id`,
        [key,pieces,weight])).rows;
      const expected={revenue:1512.5,due:0,cash:1512.5,cost:605,margin:907.5,pieces:14,weight:1.125};
      const balances=async(db:string)=>(await dbQuery(db,`SELECT s.quantity,b.remaining::float8 AS budget
        FROM inventory_stock s JOIN store_budget b USING(business_id,location_id,variant_id)
        WHERE s.location_id=$1 AND s.variant_id IN ($2,$3) ORDER BY s.variant_id`,[branch,pieces,weight])).rows;
      for(const db of [SECOND_DB,CLOUD_DB]){
        assert.deepEqual(await totals(db,basket.idempotencyKey),[expected]);
        const start=db===SECOND_DB ? 30 : 60;
        assert.deepEqual(await balances(db),[{quantity:start-14,budget:16},{quantity:start-1.125,budget:28.875}]);
      }
      const mixed={...basket,idempotencyKey:crypto.randomUUID(),
        payments:[{method:"cash",amount:1000},{method:"due",amount:512.5}]};
      const denied=await fetch(host+"/api/sales",{method:"POST",headers:session,body:JSON.stringify(mixed)});
      assert.equal(denied.status,409,await denied.text());
      const customer=(await dbQuery(CLOUD_DB,"SELECT id FROM customers WHERE client_uuid=$1",[buyer.clientUuid])).rows[0].id;
      const connected=await cloudApi("POST","/api/sales",{...mixed,customerId:customer},headers);
      assert.equal(connected.status,201,JSON.stringify(connected.json));
      assert.deepEqual(await totals(CLOUD_DB,mixed.idempotencyKey),[{...expected,due:512.5,cash:1000}]);
      assert.deepEqual(await totals(SECOND_DB,mixed.idempotencyKey),[]);
      assert.deepEqual(await balances(CLOUD_DB),[{quantity:32,budget:16},{quantity:57.75,budget:28.875}]);
      assert.deepEqual(await balances(SECOND_DB),[{quantity:16,budget:16},{quantity:28.875,budget:28.875}]);
    } finally {stopServer(second);}
  });
});

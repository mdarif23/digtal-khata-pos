import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, describe, it, type TestContext } from "node:test";
import pg from "pg";
import { ensureTestTrial, selectTestBillingPlan } from "./paid-plan-fixture.js";

// Dedicated internal cohorts. The Android path also needs the mobile workspace
// and the optional pilot schema. Never enable these switches in the running API.
const requested = process.env.EZPOS_INTERNAL_PILOT === "1";
const run = process.env.EZPOS_RECONCILIATION_RUN;
describe("Phase 13 internal pilot", { skip: !requested, concurrency: 1 }, () => {
  let sql: pg.Client;
  let server: import("node:http").Server;
  let base: string;
  before(async () => {
    assert.equal(process.env.INTEGRATION_TESTS, "1");
    assert.equal(process.env.NODE_ENV, "test");
    const target = new URL(process.env.DATABASE_URL!);
    assert.equal(target.hostname, "127.0.0.1");
    assert.equal(target.pathname, "/ezpos_test");
    assert.equal(target.search, "");
    assert.equal(process.env.JOBS_ENABLED, "false");
    assert.equal(process.env.PAYMENT_PROVIDER, "mock");
    sql = new pg.Client({ connectionString: target.href });
    await sql.connect();
    await ensureTestTrial(sql);
    const { ensureRbacSeed } = await import("../rbac/seed.js");
    await ensureRbacSeed();
    await startApi();
  });
  async function startApi() {
    const { buildApp } = await import("../app.js");
    server = buildApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";
  }
  after(async () => {
    server?.close();
    await sql?.end();
  });

  async function shop(label: string, units: number) {
    const login = { email: randomUUID() + "@example.test", password: "isolated-pilot-password" };
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    async function api(path: string, body?: unknown, extra: Record<string, string> = {}) {
      const res = await fetch(base + path, {
        headers: { ...headers, ...extra },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      const json = await res.json();
      return { status: res.status, data: json.data ?? json };
    }
    async function ok(path: string, body?: unknown, extra?: Record<string, string>) {
      const reply = await api(path, body, extra);
      assert.ok(
        [200, 201].includes(reply.status),
        path + " HTTP " + reply.status + " " + (reply.data.code ?? ""),
      );
      return reply.data;
    }
    await ok("auth/register", { ...login, fullName: "Pilot owner" });
    const session = await ok("auth/login", login);
    headers.Authorization = "Bearer " + session.accessToken;
    const businessId: number = (await ok("businesses", { name: label })).business.id;
    headers["X-Business-Id"] = String(businessId);
    const locationId: number = (await ok("locations", { name: "Main" })).id;
    headers["X-Location-Id"] = String(locationId);
    await selectTestBillingPlan(sql, businessId);
    const {
      rows: [variant],
    } = await sql.query(
      `WITH p AS (
      INSERT INTO products(business_id,name,status) VALUES($1,'Pilot tea','active') RETURNING id)
      INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
      SELECT $1,id,'tea-'||id,'active',100 FROM p RETURNING id`,
      [businessId],
    );
    const variantId: number = variant.id;
    const args = [businessId, locationId, variantId, units];
    await sql.query(
      "INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity) VALUES($1,$2,$3,$4)",
      args,
    );
    await sql.query(
      `INSERT INTO inventory_batches(business_id,location_id,variant_id,batch_number,purchase_price,quantity_received,quantity_remaining)
      VALUES($1,$2,$3,'LOT-1',40,$4,$4)`,
      args,
    );
    const stock = async () =>
      (
        await sql.query(
          `SELECT quantity::float8 AS units,reserved_quantity::float8 AS reserved
      FROM inventory_stock WHERE business_id=$1 AND location_id=$2 AND variant_id=$3`,
          args.slice(0, 3),
        )
      ).rows[0];
    async function verifyClose(shift: number, keys: string[], onlineUnits = 0) {
      const { rows } = await sql.query(
        `SELECT s.idempotency_key AS key,s.invoice_number AS invoice,
        s.final_total::float8 AS total,s.due_amount::float8 AS due,p.amount::float8 AS paid,p.payment_method,
        t.amount::float8 AS cash,m.quantity::float8 AS units
        FROM sales s JOIN sale_payments p ON p.sale_id=s.id AND p.business_id=s.business_id
        JOIN register_transactions t ON t.business_id=s.business_id AND t.reference_id=s.id AND t.type='sale'
        JOIN inventory_movements m ON m.business_id=s.business_id AND m.reference_id=s.id AND m.reference_type='sale'
        WHERE s.business_id=$1 AND s.location_id=$2 AND m.variant_id=$3 AND t.session_id=$4`,
        [businessId, locationId, variantId, shift],
      );
      assert.deepEqual(rows.map((r) => r.key).sort(), [...keys].sort());
      assert.equal(new Set(rows.map((r) => r.invoice)).size, keys.length);
      assert.ok(
        rows.every(
          (r) =>
            r.invoice &&
            r.total === 100 &&
            r.due === 0 &&
            r.payment_method === "cash" &&
            r.paid === 100 &&
            r.cash === 100 &&
            r.units === 1,
        ),
      );
      const counts = (
        await sql.query(
          `SELECT
        (SELECT count(*)::int FROM sale_payments WHERE business_id=$1) payments,
        (SELECT count(*)::int FROM sale_refunds WHERE business_id=$1) refunds,
        (SELECT count(*)::int FROM hardware_commands WHERE business_id=$1) commands,
        (SELECT count(*)::int FROM register_sessions WHERE business_id=$1 AND id=$2 AND status='closed'
          AND expected_cash=$3 AND counted_cash=$3 AND difference=0) closes`,
          [businessId, shift, 100 * keys.length],
        )
      ).rows[0];
      assert.deepEqual(counts, { payments: keys.length, refunds: 0, commands: 0, closes: 1 });
      assert.deepEqual(await stock(), { units: units - keys.length - onlineUnits, reserved: 0 });
      const movements = await sql.query(
        "SELECT quantity::float8 AS units FROM inventory_movements WHERE business_id=$1 AND variant_id=$2 AND movement_type='sale'",
        [businessId, variantId],
      );
      assert.equal(movements.rowCount, keys.length + onlineUnits);
      assert.ok(movements.rows.every((r) => r.units === 1));
    }
    // Compare the whole isolated shop after each close, including prior shifts.
    // The cancelled storefront order retains a face value but is never collectible.
    async function record(group: "mixed" | "phone", close: number, recoveryMs: number | null) {
      const mixed = group === "mixed";
      const returns = Number(mixed && close >= 2);
      const sales = mixed ? 3 + Number(close === 3) : close;
      const payments = sales - Number(mixed);
      const query = async (text: string) => (await sql.query(text, [businessId])).rows;
      const [money] = await query(`SELECT count(*)::int sales,count(distinct invoice_number)::int invoices,
          sum(final_total)::float8 gross,sum(due_amount)::float8 due,
          count(*) filter(where status='refunded')::int refunded
          FROM sales WHERE business_id=$1 AND status<>'cancelled'`);
      assert.deepEqual(money, {
        sales,
        invoices: sales,
        gross: sales * 100,
        due: mixed ? 100 : 0,
        refunded: returns,
      });
      const [ledger] = await query(`SELECT
        (SELECT count(*)::int FROM register_transactions WHERE business_id=$1 AND type='sale') cashsales,
        (SELECT count(*)::int FROM inventory_movements WHERE business_id=$1 AND movement_type='sale') movements,
        (SELECT count(*)::int FROM sale_payments WHERE business_id=$1) payments,
        (SELECT sum(amount)::float8 FROM sale_payments WHERE business_id=$1 AND payment_method='cash') paid,
        (SELECT count(*)::int FROM sale_refunds WHERE business_id=$1) refunds,
        (SELECT count(*)::int FROM register_transactions WHERE business_id=$1 AND type='cash_refund') payouts,
        (SELECT count(*)::int FROM inventory_movements WHERE business_id=$1 AND movement_type='return') returned,
        (SELECT count(*)::int FROM inventory_reservations WHERE business_id=$1) reservations,
        (SELECT count(*)::int FROM inventory_reservations WHERE business_id=$1 AND status='confirmed' AND quantity=1) confirmed,
        (SELECT count(*)::int FROM inventory_reservations WHERE business_id=$1 AND status='released' AND quantity=1) released,
        (SELECT count(*)::int FROM android_offline_grants WHERE business_id=$1) allowances,
        (SELECT count(*)::int FROM android_offline_grants WHERE business_id=$1 AND (state<>'confirmed' OR resolved_at IS NULL OR sale_id IS NULL)) unresolved,
        (SELECT count(*)::int FROM sync_outbox WHERE business_id=$1 AND state IS DISTINCT FROM 'acknowledged') pending,
        (SELECT count(*)::int FROM hardware_commands WHERE business_id=$1) commands`);
      assert.deepEqual(ledger, {
        payments,
        cashsales: payments,
        movements: sales,
        paid: payments * 100,
        refunds: returns,
        payouts: returns,
        returned: returns,
        reservations: mixed ? 2 : 0,
        confirmed: Number(mixed),
        released: Number(mixed),
        allowances: mixed ? 0 : 1,
        unresolved: 0,
        pending: 0,
        commands: 0,
      });
      const shifts = await query(`SELECT id, opening_cash::float8 opening, counted_cash::float8 counted,
        counted_cash=expected_cash AND difference=0 AND status='closed' AS balanced
        FROM register_sessions WHERE business_id=$1 ORDER BY id`);
      assert.equal(shifts.length, close);
      for (const [i, shift] of shifts.entries()) {
        assert.equal(shift.balanced, true);
        assert.equal(shift.opening, mixed && i === 1 ? 100 : 0);
        assert.equal(shift.counted, mixed ? [200, 0, 100][i] : 100);
      }
      const cash = shifts.reduce((total, s) => total + s.counted - s.opening, 0);
      const sold =
        await query(`SELECT s.id,s.final_total::float8 gross,s.status,s.due_amount::float8 due,m.variant_id,m.quantity::float8 units,
          p.amount::float8 paid,t.amount::float8 cash,t.session_id
        FROM sales s JOIN inventory_movements m ON m.business_id=s.business_id AND m.reference_id=s.id
          AND m.movement_type='sale'
        LEFT JOIN sale_payments p ON p.business_id=s.business_id AND p.sale_id=s.id
        LEFT JOIN register_transactions t ON t.business_id=s.business_id AND t.reference_id=s.id AND t.type='sale'
        WHERE s.business_id=$1 AND s.status<>'cancelled' ORDER BY s.id`);
      assert.equal(sold.length, sales);
      assert.equal(new Set(sold.map((s) => s.id)).size, sales);
      // The mixed branch has one COD order, two counter sales, then one resale.
      const shiftBySale = mixed
        ? [null, shifts[0].id, shifts[0].id, shifts[2]?.id]
        : shifts.map((s) => s.id);
      for (const [i, s] of sold.entries()) {
        assert.equal(s.gross, 100);
        assert.equal(s.status, returns && i === 2 ? "refunded" : "completed");
        assert.equal(s.variant_id, variantId);
        assert.equal(s.units, 1);
        const cod = mixed && i === 0;
        assert.equal(s.due, cod ? 100 : 0);
        assert.equal(s.paid, cod ? null : 100);
        assert.equal(s.cash, s.paid);
        assert.equal(s.session_id, shiftBySale[i]);
      }
      const payouts =
        await query(`SELECT f.sale_id, f.refund_total::float8 refund,t.amount::float8 cash,t.session_id,
          m.quantity::float8 units,m.variant_id
        FROM sale_refunds f JOIN register_transactions t ON t.business_id=f.business_id AND t.type='cash_refund'
          AND t.reference_type='sale_refund' AND t.reference_id=f.id
        JOIN inventory_movements m ON m.business_id=f.business_id AND m.movement_type='return'
          AND m.reference_type='sale_refund' AND m.reference_id=f.id
        WHERE f.business_id=$1 AND f.status='restock' AND f.refund_method='cash'`);
      assert.deepEqual(
        payouts,
        returns
          ? [
              {
                sale_id: sold[2].id,
                refund: 100,
                cash: 100,
                session_id: shifts[1].id,
                units: 1,
                variant_id: variantId,
              },
            ]
          : [],
      );
      const refunds = payouts[0]?.refund ?? 0;
      assert.equal(ledger.paid - refunds, cash);
      const remaining = await stock();
      assert.deepEqual(remaining, { units: units - sales + returns, reserved: 0 });
      console.log(
        "RECONCILED_CLOSE",
        JSON.stringify({
          run,
          group,
          close,
          drawers: shifts.length,
          sales,
          gross: money.gross,
          paid: ledger.paid,
          refunds,
          cash,
          due: money.due,
          confirmed: ledger.confirmed,
          released: ledger.released,
          reserved: remaining.reserved,
          sold: sold.length,
          returned: ledger.returned,
          stock: remaining.units,
          pending: ledger.pending,
          oldestMs: null,
          recoveryMs,
        }),
      );
    }
    return {
      record,
      api,
      ok,
      login,
      businessId,
      locationId,
      variantId,
      owner: session.user.id,
      stock,
      verifyClose,
    };
  }

  async function enableLabPhones(t: TestContext) {
    const { env } = await import("../config/env.js");
    const original = {
      androidReads: env.androidReads,
      androidOffline: env.androidOffline,
      androidCheckout: env.androidCheckout,
      nativeEnrollmentEnabled: env.nativeEnrollmentEnabled,
    };
    t.after(() => {
      Object.assign(env, original);
    });
    Object.assign(env, {
      androidReads: true,
      androidOffline: true,
      androidCheckout: true,
      nativeEnrollmentEnabled: true,
    });
    return env;
  }

  async function phone(label: string, units = 3) {
    const shopInfo = await shop(label, units);
    const { api, ok, login, businessId, locationId, variantId, owner } = shopInfo;
    const device = {
      ...login,
      businessId,
      locationId,
      platform: "android",
      installationId: randomUUID(),
      installationKey: randomBytes(32).toString("base64url"),
    };
    const path = "auth/device/android/";
    const { terminalId, code } = await ok(path + "setup", device);
    const session = await ok("auth/device/login", { ...device, terminalId, code });
    const auth = { Authorization: "Bearer " + session.accessToken };
    const call = (route: string, data?: unknown) => ok(path + route, data, auth);
    const drawer = (await call("till")).drawers.find((d: { name: string }) =>
      d.name.startsWith("Android "),
    ).id;
    const shiftId = (await call("open", { drawer, amount: 0 })).id;
    const basket = { shiftId, key: randomUUID(), items: [{ variantId, quantity: 1 }] };
    assert.equal((await api(path + "reserve", basket, auth)).status, 403);
    const scope = [businessId, locationId, terminalId, owner, device.installationId];
    const approve = async () => {
      const result = await sql.query(
        `INSERT INTO android_offline_approvals(business_id,location_id,terminal_id,user_id,installation_id,approved_by,valid_until)
      VALUES($1,$2,$3,$4,$5,$4,now()+interval '4 minutes')`,
        scope,
      );
      assert.equal(result.rowCount, 1);
      assert.equal((await call("till")).offline, true);
    };
    // This changes only this synthetic assignment. Outstanding grants and
    // receipt rows must survive, including those still waiting for upload.
    const pause = async () => {
      const result = await sql.query(
        `UPDATE android_offline_approvals SET valid_until=clock_timestamp()
        WHERE business_id=$1 AND location_id=$2 AND terminal_id=$3 AND user_id=$4
          AND installation_id=$5 AND valid_until>clock_timestamp()`,
        scope,
      );
      assert.equal(result.rowCount, 1);
      assert.equal((await call("till")).offline, false);
    };
    const request = (route: string, body: unknown) => api(path + route, body, auth);
    return { ...shopInfo, approve, pause, path, auth, call, request, drawer, shiftId, basket };
  }

  it("Android refuses a cash quote for reserved or expired components and recovers without a sale", async (t) => {
    await enableLabPhones(t);
    const { businessId, locationId, variantId, stock, call, request, shiftId } = await phone("Component check", 2);
    const { rows: [pack] } = await sql.query(`WITH p AS (
      INSERT INTO products(business_id,name,status) VALUES($1,'Tea pack','active') RETURNING id)
      INSERT INTO product_variants(business_id,product_id,sku,status,selling_price)
      SELECT $1,id,'pack-'||id,'active',200 FROM p RETURNING id`, [businessId]);
    await sql.query(`INSERT INTO bom_components(business_id,parent_variant_id,component_variant_id,quantity,waste_percent)
      VALUES($1,$2,$3,1,25)`, [businessId, pack.id, variantId]);
    const { rows: [hold] } = await sql.query(`WITH terminal AS (
      INSERT INTO pos_terminals(business_id,location_id,name) VALUES($1,$2,'Browser hold') RETURNING id)
      INSERT INTO offline_allocations(business_id,location_id,terminal_id,variant_id,allocated_qty,expires_at)
      SELECT $1,$2,id,$3,1,now()+interval '1 hour' FROM terminal RETURNING id`, [businessId, locationId, variantId]);
    const cart = { shiftId, customerId: null, items: [{ variantId: pack.id, quantity: 1, uomConversionId: null }] };
    const held = await request("quote", cart);
    assert.equal(held.status, 409);
    assert.equal(held.data.code, "COMPONENT_STOCK_SHORTAGE");
    assert.match(held.data.message, /Pilot tea.*Need 1\.25, available 1.*reservations/);
    await sql.query("UPDATE offline_allocations SET status='released' WHERE id=$1", [hold.id]);
    await sql.query("UPDATE inventory_batches SET expiry_date=current_date-2 WHERE variant_id=$1", [variantId]);
    const expired = await request("quote", cart);
    assert.equal(expired.status, 409);
    assert.equal(expired.data.code, "COMPONENT_STOCK_SHORTAGE");
    assert.match(expired.data.message, /Pilot tea.*available 0.*expiry/);
    await sql.query("UPDATE inventory_batches SET expiry_date=null WHERE variant_id=$1", [variantId]);
    assert.equal((await call("quote", cart)).total, 200);
    assert.deepEqual(await stock(), { units: 2, reserved: 0 });
    assert.equal((await call("close", { shiftId, counted: 0, key: randomUUID() })).difference, 0);
  });

  for (const sharedOwner of [false, true]) {
  it("Android, Windows and web checkout replay safely and compete for the last unit" +
    (sharedOwner ? " with one cashier on both native tills" : ""), async (t) => {
    const env = await enableLabPhones(t);
    const previous = env.windowsPilot;
    t.after(() => { Object.assign(env, { windowsPilot: previous }); });
    Object.assign(env, { windowsPilot: true });
    // Extra rounds are opt-in so the normal CI drill stays small.
    const rounds = Number(process.env.EZPOS_REGISTER_STRESS_ROUNDS ?? 0);
    assert.ok(Number.isInteger(rounds) && rounds >= 0 && rounds <= 100);
    const units = 4 + 3 * rounds;
    const phoneTill = await phone("Three registers", units);
    const { ok, api, businessId, locationId, variantId, stock, call, basket, shiftId } = phoneTill;
    const role = (await sql.query("SELECT id FROM roles WHERE business_id=$1 AND slug='cashier'", [businessId])).rows[0].id;
    async function counter(platform: "windows" | "web") {
      const sameCashier = sharedOwner && platform === "windows";
      const credentials = sameCashier ? phoneTill.login :
        { email: randomUUID() + "@example.test", password: phoneTill.login.password };
      if (!sameCashier) await ok("users", { ...credentials, fullName: platform + " cashier", roleIds: [role], locationIds: [locationId] });
      const terminalId = (await ok("terminals", { name: platform + " register" })).id;
      const drawer = (await ok("registers", { name: platform + " drawer" })).id;
      const auth = platform === "windows"
        ? await ok("auth/device/login", {
            ...credentials, platform, terminalId, businessId, locationId,
            installationId: randomUUID(), installationKey: randomBytes(32).toString("base64url"),
            code: (await ok("devices/issue", { kind: "station", terminalId })).code,
          })
        : await ok("auth/login", credentials);
      const station = { Authorization: "Bearer " + auth.accessToken, "X-Terminal-Id": String(terminalId) };
      if (sameCashier) {
        assert.equal((await api("registers/" + drawer + "/open", { openingCash: 0 }, station)).status, 409);
        await sql.query(
          "INSERT INTO pos_settings (business_id,allow_multiple_drawer_sessions) VALUES ($1,true) " +
          "ON CONFLICT (business_id) DO UPDATE SET allow_multiple_drawer_sessions=true", [businessId]);
      }
      const shift = (await ok("registers/" + drawer + "/open", { openingCash: 0 }, station)).id;
      assert.equal((await ok("sessions/current", undefined, station)).id, shift);
      assert.equal((await call("till")).shift.id, shiftId);
      const headers = { ...station, "X-Register-Session-Id": String(shift) };
      return {
        shift,
        checkout() {
          const sale = {
            saleDate: new Date().toISOString(), customerId: null, discount: null, vatPercent: 0,
            payments: [{ method: "cash", amount: 100, tendered: 100 }],
            idempotencyKey: randomUUID(), reviewedTotal: 100,
            items: [{ variantId, quantity: 1, unitPrice: 100, uomConversionId: null, discount: null }],
          };
          return () => api("sales", sale, headers);
        },
        close: (countedCash: number) => ok("sessions/" + shift + "/close", { countedCash }, headers),
      };
    }
    const windows = await counter("windows");
    const web = await counter("web");
    await phoneTill.approve();
    const ticket = await call("reserve", basket);
    const upload = () => call("upload", { key: basket.key, at: ticket.issued + 1, cash: ticket.poisha });
    const winSale = windows.checkout(), webSale = web.checkout();
    const [receipt, win, browser] = await Promise.all([upload(), winSale(), webSale()]);
    for (const result of [win, browser])
      assert.ok([200, 201].includes(result.status), result.status + " " + result.data.message);
    const [retry, winRetry, webRetry] = await Promise.all([upload(), winSale(), webSale()]);
    assert.equal(retry.saleId, receipt.saleId);
    assert.equal(winRetry.data.sale.id, win.data.sale.id);
    assert.equal(webRetry.data.sale.id, browser.data.sale.id);
    await call("resolve", { key: basket.key, saleId: receipt.saleId });
    for (let i = 0; i < rounds; i++) {
      const q = await call("quote", {
        shiftId, customerId: null, items: [{ variantId, quantity: 1, uomConversionId: null }],
      });
      const pay = () => phoneTill.request("pay", { value: q.value, signature: q.signature, cash: 100 });
      const pc = windows.checkout(), webPos = web.checkout();
      const batch = () => Promise.all([pay(), pc(), webPos()]);
      const first = await batch();
      const replay = await batch();
      for (const result of [...first, ...replay])
        assert.ok([200,201].includes(result.status), "Round " + i + " returned " + result.status + " " + result.data.code);
      const ids = (results: typeof first) => results.map((reply, idx) =>
        idx === 0 ? reply.data.invoice : reply.data.sale.invoiceNumber);
      const original = ids(first);
      assert.ok(original.every(id => typeof id === "string" && id.length > 0));
      assert.equal(new Set(original).size, 3);
      assert.deepEqual(ids(replay), original);
      assert.deepEqual(await stock(), { units: units - 3 * (i + 2), reserved: 0 });
    }
    assert.deepEqual(await stock(), { units: 1, reserved: 0 });
    const quote = await call("quote", {
      shiftId, customerId: null, items: [{ variantId, quantity: 1, uomConversionId: null }],
    });
    const race = await Promise.all([
      phoneTill.request("pay", { value: quote.value, signature: quote.signature, cash: 100 }),
      windows.checkout()(), web.checkout()(),
    ]);
    const accepted = race.map(r => [200, 201].includes(r.status));
    assert.equal(accepted.filter(Boolean).length, 1, JSON.stringify(race.map(r => r.status)));
    for (const [i, result] of race.entries()) {
      if (accepted[i]) continue;
      // validateStock reports exhausted inventory as 404. A missing route
      // or unrelated 404 must still fail this test.
      assert.ok([404, 409].includes(result.status),
        ["Android", "Windows", "web"][i] + " HTTP " + result.status + " " + result.data.message);
      assert.match(result.data.message, /insufficient stock/i);
      assert.equal(result.data.code, "POS_STOCK_SHORTAGE");
      assert.deepEqual(result.data.details, {variantId,available:0});
    }
    assert.deepEqual(await stock(), { units: 0, reserved: 0 });
    const counts = accepted.map(won => 100 * (rounds + (won ? 2 : 1)));
    await call("close", { shiftId, counted: counts[0], key: randomUUID() });
    await windows.close(counts[1]!);
    await web.close(counts[2]!);
    const { rows } = await sql.query(`
      SELECT count(*)::int AS lines, count(distinct s.invoice_number)::int AS invoices,
        count(distinct s.terminal_id)::int AS terminals, sum(p.amount)::float8 AS paid,
        sum(t.amount)::float8 AS cash, sum(m.quantity)::int AS units,
        count(distinct r.id)::int AS balanced
      FROM sales s JOIN sale_payments p ON p.sale_id=s.id
      JOIN register_transactions t ON t.reference_id=s.id AND t.type='sale'
      JOIN register_sessions r ON r.id=t.session_id AND r.terminal_id=s.terminal_id AND r.status='closed' AND r.difference=0
      JOIN inventory_movements m ON m.reference_id=s.id AND m.reference_type='sale'
      WHERE s.business_id=$1 AND s.due_amount=0`, [businessId]);
    assert.deepEqual(rows[0], {lines:units, invoices:units, terminals:3, paid:100*units, cash:100*units, units, balanced:3});
    if (rounds) t.diagnostic(JSON.stringify({rounds, ...rows[0], lastUnitWinners: accepted.filter(Boolean).length}));
  });

  }

  it("phone only: disconnect, preserve a cash basket, recover after a write pause and close", async (t) => {
    const env = await enableLabPhones(t);
    const { call, approve, api, path, auth, shiftId, basket, verifyClose, record, drawer, variantId } =
      await phone("Phone only");
    await approve();
    const ticket = await call("reserve", basket);
    assert.equal(ticket.poisha, 10000);
    const payment = { key: basket.key, cash: ticket.poisha, at: ticket.issued + 1 };
    const mobile = "../../../mobile/";
    const { snapshotPending } = await import(
      new URL(mobile + "test/recovery-fixture.mjs", import.meta.url).href
    );
    const { reconcile } = await import(
      new URL(mobile + "src/platform/allowances.ts", import.meta.url).href
    );
    const ledger = await snapshotPending(t, basket, ticket, payment);
    assert.equal(
      (await api(path + "close", { shiftId, counted: 100, key: randomUUID() }, auth)).status,
      409,
    );
    const routes: string[] = [];
    let invoice: string | undefined;
    const sync = () =>
      reconcile(
        ledger,
        () => assert.fail("unexpected reservation"),
        async (route: string, data: unknown) => {
          routes.push(route);
          const result = await call(route, data);
          if (route === "upload") {
            assert.ok(result.invoice);
            if (!invoice) {
              invoice = result.invoice;
              throw Error("lost upload reply");
            }
            assert.equal(result.invoice, invoice);
          }
          return result;
        },
        () => false,
      );
    const started = performance.now();
    await assert.rejects(sync(), /lost upload reply/);
    assert.equal(ledger.list()[0].state, "pending");
    Object.assign(env, { androidOffline: false, nativeEnrollmentEnabled: false });
    assert.equal((await api(path + "reserve", { ...basket, key: randomUUID() }, auth)).status, 403);
    await sync();
    await sync();
    assert.deepEqual(routes, ["upload", "upload", "resolve"]);
    assert.equal(ledger.list()[0].state, "confirmed");
    const recovered = Math.ceil(performance.now() - started);
    assert.equal((await call("close", { shiftId, counted: 100, key: randomUUID() })).difference, 0);
    await verifyClose(shiftId, [basket.key]);
    if (run) {
      await record("phone", 1, recovered);
      for (const close of [2, 3]) {
        const id = (await call("open", { drawer, amount: 0 })).id;
        const { value, signature } = await call("quote", {
          shiftId: id,
          customerId: null,
          items: [{ variantId, quantity: 1, uomConversionId: null }],
        });
        const payment = { value, signature, cash: 100 };
        const receipt = await call("pay", payment);
        assert.ok(receipt.invoice);
        assert.equal((await call("pay", payment)).invoice, receipt.invoice);
        assert.equal((await call("close", { shiftId: id, counted: 100, key: randomUUID() })).difference, 0);
        assert.deepEqual(
          ledger.list().map((r: { state: string }) => r.state),
          ["confirmed"],
        );
        await record("phone", close, null);
      }
      return;
    }
    console.log(
      "PHONE_PILOT",
      JSON.stringify({ uploads: 2, invoices: 1, cash: 100, pending: 0, remaining: 2 }),
    );
  });

  if (process.env.EZPOS_HANDOVER_TEST === "1")
    it("controlled groups: pause one installation, recover its receipt and keep other tills operating", async (t) => {
      assert.ok(!run, "Run the handover separately from daily reconciliation");
      const env = await enableLabPhones(t);
      const mobile = "../../../mobile/";
      const { snapshotPending } = await import(
        new URL(mobile + "test/recovery-fixture.mjs", import.meta.url).href
      );
      const { reconcile } = await import(
        new URL(mobile + "src/platform/allowances.ts", import.meta.url).href
      );
      type Phone = Awaited<ReturnType<typeof phone>>;
      async function payment(p: Phone) {
        const ticket = await p.call("reserve", p.basket);
        assert.equal(ticket.poisha, 10000);
        const tender = { key: p.basket.key, cash: ticket.poisha, at: ticket.issued + 1 };
        const ledger = await snapshotPending(t, p.basket, ticket, tender);
        const routes: string[] = [];
        const sync = (lose?: string) =>
          reconcile(
            ledger,
            () => assert.fail("unexpected new request"),
            async (route: string, body: unknown) => {
              routes.push(route);
              const reply = await p.call(route, body);
              if (route === lose) throw Error("reply withheld after " + route);
              return reply;
            },
            () => false,
          );
        return { ledger, routes, sync, tender };
      }
      async function close(p: Phone, key: string) {
        const result = await p.call("close", { shiftId: p.shiftId, counted: 100, key: randomUUID() });
        assert.equal(result.difference, 0);
        await p.verifyClose(p.shiftId, [key]);
      }
      const denied = async (p: Phone) => {
        assert.equal((await p.call("till")).offline, false);
        assert.equal((await p.request("reserve", { ...p.basket, key: randomUUID() })).status, 403);
      };

      // Start with one grant. The next merchant can only enter after the
      // first merchant's original invoice, cash, stock and shift all agree.
      const first = await phone("Initial lab shop");
      await first.approve();
      const original = await payment(first);
      await original.sync();
      assert.equal(original.ledger.list()[0].state, "confirmed");
      await close(first, first.basket.key);
      const next = await phone("Second lab shop");
      const control = await phone("Connected only");
      // No new installation is needed to change a single existing allowance.
      Object.assign(env, { nativeEnrollmentEnabled: false });
      await denied(next);
      await denied(control);
      await next.approve();
      await denied(control);
      for (const p of [next, control]) {
        const till = await p.call("till");
        for (const feature of ["trade", "stockTools", "officeTools", "registerOperations"])
          assert.equal(till[feature], false, feature + " must stay disabled");
      }
      const interrupted = await payment(next);
      const reference = next.basket.key;
      const recovery = "sync/recovery";
      const inspect = () => next.ok(recovery, { reference, request: randomUUID(), decision: "inspect" });
      assert.equal((await inspect()).state, "device_pending");
      await assert.rejects(interrupted.sync("upload"), /reply withheld after upload/);
      const saved = interrupted.ledger.list();
      assert.equal(saved.length, 1);
      assert.equal(saved[0].state, "pending");
      const grant = async () =>
        (
          await sql.query(
            `SELECT g.state,s.id,s.invoice_number AS invoice
        FROM android_offline_grants g JOIN sales s ON s.business_id=g.business_id AND s.id=g.sale_id
        WHERE g.business_id=$1 AND g.op=$2 AND s.idempotency_key=g.op::text`,
            [next.businessId, next.basket.key],
          )
        ).rows;
      const accepted = await grant();
      assert.equal(accepted.length, 1);
      assert.equal(accepted[0].state, "posted");
      const { id, invoice } = accepted[0];
      assert.ok(invoice);
      await next.pause();
      await denied(next);
      assert.deepEqual(interrupted.ledger.list(), saved);
      assert.deepEqual(await grant(), accepted);
      assert.equal(
        (await next.request("close", { shiftId: next.shiftId, counted: 100, key: randomUUID() })).status,
        409,
      );
      assert.equal((await control.request("upload", interrupted.tender)).status, 409);
      const lookup = "sales/" + id + "/receipt";
      assert.equal((await control.api(lookup)).status, 404);
      assert.equal((await next.ok(lookup)).invoiceNumber, invoice);
      const foreign = await control.api(recovery, {
        reference,
        request: randomUUID(),
        decision: "inspect",
      });
      assert.equal(foreign.status, 404);
      assert.ok(!JSON.stringify(foreign.data).includes(invoice));
      const review = await inspect();
      assert.equal(review.state, "device_ack");
      assert.equal(review.verifiable, false);
      const early = { reference, decision: "verify", revision: review.revision, request: randomUUID() };
      assert.equal((await next.api(recovery, early)).status, 409);
      const escalate = { ...early, decision: "escalate", request: randomUUID() };
      for (let attempt = 0; attempt < 2; attempt++)
        assert.equal((await next.ok(recovery, escalate)).last.action, "recovery.escalate");
      assert.deepEqual(await grant(), accepted);

      // The pause is scoped. An already-approved till can reserve and
      // surrender an unused basket. The unapproved one can still take cash online.
      const more = await first.call("open", { drawer: first.drawer, amount: 0 });
      const unused = { ...first.basket, shiftId: more.id, key: randomUUID() };
      assert.equal((await first.call("reserve", unused)).poisha, 10000);
      assert.equal((await first.call("resolve", { key: unused.key, saleId: null })).state, "released");
      await first.pause();
      assert.equal(
        (await first.call("close", { shiftId: more.id, counted: 0, key: randomUUID() })).difference,
        0,
      );
      assert.deepEqual(await first.stock(), { units: 2, reserved: 0 });
      await denied(control);
      const { value, signature } = await control.call("quote", {
        shiftId: control.shiftId,
        customerId: null,
        items: [{ variantId: control.variantId, quantity: 1, uomConversionId: null }],
      });
      const connected = await control.call("pay", { value, signature, cash: 100 });
      await close(control, connected.key);
      assert.equal(env.androidOffline, true);

      // Lose the acknowledgement too. SQLite must retry only resolution.
      await assert.rejects(interrupted.sync("resolve"), /reply withheld after resolve/);
      const pendingAck = interrupted.ledger.list()[0];
      assert.equal(pendingAck.state, "ack");
      assert.equal(pendingAck.receipt.invoice, invoice);
      assert.equal(pendingAck.receipt.saleId, id);
      await interrupted.sync();
      await interrupted.sync();
      assert.deepEqual(interrupted.routes, ["upload", "upload", "resolve", "resolve"]);
      assert.equal(interrupted.ledger.list()[0].state, "confirmed");
      assert.deepEqual(await grant(), [{ state: "confirmed", id, invoice }]);
      await denied(next);
      await close(next, next.basket.key);
      assert.equal((await next.api(recovery, { ...early, request: randomUUID() })).status, 409);
      const confirmed = await inspect();
      assert.equal(confirmed.state, "confirmed");
      assert.equal(confirmed.verifiable, true);
      assert.equal(confirmed.invoice, invoice);
      assert.equal(confirmed.last.action, "recovery.escalate");
      const verify = { ...early, request: randomUUID(), revision: confirmed.revision };
      for (let attempt = 0; attempt < 2; attempt++)
        assert.equal((await next.ok(recovery, verify)).last.action, "recovery.verify");
      const actions = await sql.query(
        `SELECT action,actor_user_id FROM audit_log
        WHERE business_id=$1 AND location_id=$2 AND metadata->>'operation'=$3
        AND action IN ('recovery.escalate','recovery.verify') ORDER BY id`,
        [next.businessId, next.locationId, reference],
      );
      assert.deepEqual(
        actions.rows,
        ["recovery.escalate", "recovery.verify"].map((action) => ({ action, actor_user_id: next.owner })),
      );
      const shops = [first.businessId, next.businessId, control.businessId];
      const summary = (
        await sql.query(
          `SELECT
        (SELECT count(*)::int FROM android_offline_approvals WHERE business_id=ANY($1) AND valid_until>now()) active,
        (SELECT count(*)::int FROM android_offline_grants WHERE business_id=ANY($1) AND state='confirmed') confirmed,
        (SELECT count(*)::int FROM android_offline_grants WHERE business_id=ANY($1) AND state='released') released,
        (SELECT count(*)::int FROM android_offline_grants WHERE business_id=ANY($1) AND resolved_at IS NULL) pending,
        (SELECT count(*)::int FROM register_sessions WHERE business_id=ANY($1) AND status='closed' AND difference=0) balanced,
        (SELECT count(*)::int FROM sales WHERE business_id=ANY($1)) sales,
        (SELECT sum(amount)::float8 FROM sale_payments WHERE business_id=ANY($1)) paid,
        (SELECT count(*)::int FROM hardware_commands WHERE business_id=ANY($1)) hardware`,
          [shops],
        )
      ).rows[0];
      assert.deepEqual(summary, {
        active: 0,
        confirmed: 2,
        released: 1,
        pending: 0,
        balanced: 4,
        sales: 3,
        paid: 300,
        hardware: 0,
      });
      console.log(
        "LAB_HANDOVER",
        JSON.stringify({ ...summary, actions: actions.rows.map((a) => a.action) }),
      );
    });

  it("mixed branch: protect the storefront hold and accept the last unit only after cancellation", async () => {
    const { createOnlineOrder, confirmOnlineOrder, cancelOnlineOrder } =
      await import("../modules/commerce/orders.service.js");
    const { api, ok, businessId, locationId, variantId, owner, stock, verifyClose, record } = await shop(
      "Mixed storefront",
      3,
    );
    const terminal = (await ok("terminals", { name: "Web till" })).id;
    const drawer = (await ok("registers", { name: "Counter drawer" })).id;
    const station = { "X-Terminal-Id": String(terminal) };
    const shiftId = (await ok("registers/" + drawer + "/open", { openingCash: 0 }, station)).id;
    const till = { ...station, "X-Register-Session-Id": String(shiftId) };
    const order = {
      businessId,
      locationId,
      channel: "custom_storefront" as const,
      integrationId: null,
      customer: { name: "Lab shopper", phone: "1700000000" },
      lines: [{ variantId, quantity: 1 }],
      idempotencyKey: "online-" + randomUUID(),
      requestHash: "b".repeat(64),
    };
    const [original, repeated] = await Promise.all([createOnlineOrder(order), createOnlineOrder(order)]);
    assert.equal(original.saleId, repeated.saleId);
    assert.notEqual(original.duplicated, repeated.duplicated);
    assert.deepEqual(await stock(), { units: 3, reserved: 1 });
    // Confirm a second, independent order twice. The unpaid COD balance must
    // stay outside the cashier's drawer even though the unit has been sold.
    const cod = await createOnlineOrder({
      ...order,
      idempotencyKey: "cod-" + randomUUID(),
      requestHash: "c".repeat(64),
    });
    assert.notEqual(cod.saleId, original.saleId);
    assert.deepEqual(await stock(), { units: 3, reserved: 2 });
    for (let i = 0; i < 2; i++) {
      assert.equal(
        (await confirmOnlineOrder(businessId, cod.saleId, { paymentMode: "cod" })).status,
        "completed",
      );
      assert.deepEqual(await stock(), { units: 2, reserved: 1 });
    }
    const basket = () => ({
      saleDate: new Date().toISOString(),
      customerId: null,
      discount: null,
      vatPercent: 0,
      payments: [{ method: "cash", amount: 100, tendered: 100 }],
      idempotencyKey: randomUUID(),
      items: [{ variantId, quantity: 1, unitPrice: 100, discount: null }],
    });
    const first = basket();
    const [sale, retry] = await Promise.all([ok("sales", first, till), ok("sales", first, till)]);
    assert.equal(sale.sale.id, retry.sale.id);
    assert.equal(sale.sale.invoiceNumber, retry.sale.invoiceNumber);
    assert.notEqual(sale.sale.invoiceNumber, original.invoiceNumber);
    const receiptPath = "sales/" + sale.sale.id + "/receipt";
    assert.equal((await ok(receiptPath)).invoiceNumber, sale.sale.invoiceNumber);
    const unrelated = await shop("Separate business", 1);
    const hidden = await unrelated.api(receiptPath);
    assert.equal(hidden.status, 404);
    assert.equal(JSON.stringify(hidden.data).includes(sale.sale.invoiceNumber), false);
    assert.deepEqual(await stock(), { units: 1, reserved: 1 });
    const blocked = basket();
    const denied = await api("sales", blocked, till);
    assert.ok([400, 409].includes(denied.status), "reserved unit HTTP " + denied.status);
    assert.match(denied.data.message, /stock|available|reserved/i);
    assert.deepEqual(await stock(), { units: 1, reserved: 1 });
    assert.equal(
      (
        await sql.query("SELECT FROM sales WHERE business_id=$1 AND idempotency_key=$2", [
          businessId,
          blocked.idempotencyKey,
        ])
      ).rowCount,
      0,
    );
    await cancelOnlineOrder(businessId, original.saleId, "Cancelled in lab", owner);
    assert.equal((await createOnlineOrder(order)).saleId, original.saleId);
    assert.deepEqual(await stock(), { units: 1, reserved: 0 });
    const last = basket();
    const final = await ok("sales", last, till);
    assert.notEqual(final.sale.id, sale.sale.id);
    assert.equal((await ok("sales", last, till)).sale.id, final.sale.id);
    await ok("sessions/" + shiftId + "/close", { countedCash: 200 }, till);
    await verifyClose(shiftId, [first.idempotencyKey, last.idempotencyKey], 1);
    const orders = await sql.query(
      `SELECT s.id,s.status,r.status AS reservation FROM sales s
      JOIN inventory_reservations r ON r.sale_id=s.id AND r.business_id=s.business_id
      WHERE s.business_id=$1 AND s.channel='custom_storefront' ORDER BY s.id`,
      [businessId],
    );
    assert.deepEqual(orders.rows, [
      { id: original.saleId, status: "cancelled", reservation: "released" },
      { id: cod.saleId, status: "completed", reservation: "confirmed" },
    ]);
    const due = await sql.query(
      `SELECT payment_status, due_amount::float8 AS balance,final_total::float8 AS total
      FROM sales WHERE business_id=$1 AND id=$2`,
      [businessId, cod.saleId],
    );
    assert.deepEqual(due.rows, [{ payment_status: "unpaid", balance: 100, total: 100 }]);
    if (run) {
      await record("mixed", 1, null);
      const open = async (openingCash: number) => {
        const { id } = await ok("registers/" + drawer + "/open", { openingCash }, station);
        return { id, headers: { ...station, "X-Register-Session-Id": String(id) } };
      };
      const second = await open(100);
      const item = (await sql.query("SELECT id FROM sale_items WHERE sale_id=$1", [final.sale.id])).rows[0];
      const refund = {
        reason: "customer_request",
        disposition: "restock",
        refundMethod: "cash",
        idempotencyKey: randomUUID(),
      };
      const payout = () => ok("sold_products/refund/" + item.id, refund, second.headers);
      // Retain the first response for comparison only. Replay the same request
      // while the API is down and again after restarting the listener.
      const started = performance.now();
      const accepted = await payout();
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      await assert.rejects(payout(), /fetch failed/);
      await startApi();
      const replay = await payout();
      assert.ok(accepted.refundId);
      assert.equal(replay.refundId, accepted.refundId);
      const recovered = Math.ceil(performance.now() - started);
      await ok("sessions/" + second.id + "/close", { countedCash: 0 }, second.headers);
      await record("mixed", 2, recovered);
      const third = await open(0);
      const again = basket();
      const resale = await ok("sales", again, third.headers);
      assert.equal((await ok("sales", again, third.headers)).sale.id, resale.sale.id);
      await ok("sessions/" + third.id + "/close", { countedCash: 100 }, third.headers);
      await record("mixed", 3, null);
      return;
    }
    console.log(
      "MIXED_PILOT",
      JSON.stringify({
        orders: 2,
        codDue: 100,
        released: 1,
        blocked: 1,
        paidSales: 2,
        cash: 200,
        remaining: 0,
        foreignReceipt: hidden.status,
      }),
    );
  });
});

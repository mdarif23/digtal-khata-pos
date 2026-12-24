import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";

type Response = Promise<{status: number; data: any}>;
type Context = {
  sql: pg.Client;
  api: (path: string, body?: unknown, token?: string, terminal?: number) => Response;
  call: ((body: unknown) => Response) & {token: string; terminal: number};
  other: (body: unknown) => Response;
  drawer: number;
  businessId: number;
  platform: string;
};

// Exercise the shared till and the phone's original checkout route. Both must
// protect the same drawer from guessed counts, lost replies and competing closes.
export async function qualifyRegisterCounts({
  sql, api, call, other, drawer, businessId, platform,
}: Context) {
  const phone = (route: string, data?: unknown) =>
    api("auth/device/android/"+route, data, call.token, call.terminal);
  const status = () => call({action: "status"});
  const opening = [{value: 10, count: 2}, {value: 0.5, count: 1}];
  const closing = [{value: 10, count: 2}, {value: 1, count: 2}];
  const notes = "Second count confirmed";
  const previous = (await sql.query("SELECT register_reconciliation_policy AS policy FROM pos_settings WHERE business_id=$1", [businessId])).rows[0];
  const config = (await sql.query("SELECT * FROM register_denomination_configs WHERE business_id=$1", [businessId])).rows[0];
  try {
    await sql.query(`INSERT INTO pos_settings (business_id,register_reconciliation_policy)
      VALUES ($1,'{"blindClose":true,"shortageThreshold":1,"overageThreshold":1}')
      ON CONFLICT (business_id) DO UPDATE SET register_reconciliation_policy=EXCLUDED.register_reconciliation_policy`, [businessId]);
    await sql.query(`INSERT INTO register_denomination_configs (business_id,denominations)
      VALUES ($1,'[10,1,0.5]') ON CONFLICT (business_id) DO UPDATE SET denominations=EXCLUDED.denominations`, [businessId]);
    const menu = (await status()).data;
    assert.equal(menu.denominationCounts, true);
    assert.deepEqual(menu.denominationValues, [10, 1, 0.5]);
    const open = {action: "open", drawer, key: randomUUID(), amount: 20.5, denominations: opening};
    assert.equal((await call({...open, amount: 20})).status, 400);
    const started = await call(open);
    assert.equal(started.status, 200, JSON.stringify(started.data));
    assert.deepEqual(await call(open), started);
    const shiftId = started.data.shiftId;
    assert.equal((await call({...open, denominations: [{value: 0.5, count: 41}]})).status, 409);
    const deposit = {action: "cash_in", key: randomUUID(), shiftId, amount: 3, note: "Float"};
    assert.equal((await call(deposit)).status, 200);
    const active = (await status()).data;
    assert.equal(active.shift.blindCount, true);
    assert.equal(active.shift.expectedCash, null);
    assert.deepEqual(active.blockers, {offline: 0, payments: 0});
    const hidden = (await api("sessions/"+shiftId)).data;
    assert.equal(hidden.expectedCash, null);
    assert.deepEqual(hidden.transactions, []);
    assert.deepEqual(hidden.counts, []);
    const closeWindow = active.shift.closeWindow;
    assert.equal(closeWindow, active.shift.openedAt);
    const close = {action: "close", key: randomUUID(), shiftId, amount: 22, denominations: closing, notes, closeWindow};
    for (const denominations of [
      [], [{value: 1, count: 0}], [{value: 0.001, count: 22000}],
      [{value: 1, count: 11}, {value: 1, count: 11}], [{value: 44, count: 0.5}],
    ]) assert.equal((await call({...close, denominations})).status, 400);
    const [posted, replay] = await Promise.all([call(close), call(close)]);
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
    assert.deepEqual(replay, posted);
    assert.deepEqual(posted.data, {
      action: "close", key: close.key, shiftId, amount: 22, expected: 23.5, difference: -1.5,
    });
    assert.deepEqual(await call({action: "recover", key: close.key}), posted);
    assert.equal((await other({action: "recover", key: close.key})).status, 409);
    assert.equal((await call({...close, notes: "Altered reason"})).status, 409);
    assert.equal((await call({...close, denominations: [{value: 1, count: 22}]})).status, 409);
    assert.equal((await call({...deposit, key: randomUUID()})).status, 409);
    const saved = await sql.query(`SELECT s.opening_denominations AS opening, s.counted_denominations AS closing,
      c.counted_denominations AS sheet, c.notes, c.difference::float8 AS difference, c.request_id AS op
      FROM register_sessions s JOIN register_reconciliations c ON c.session_id=s.id
      WHERE s.business_id=$1 AND s.id=$2 AND c.kind='closing'`, [businessId, shiftId]);
    assert.deepEqual(saved.rows, [{opening, closing, sheet: closing, notes, difference: -1.5, op: close.key}]);
    const detail = (await api("sessions/"+shiftId)).data;
    assert.equal(detail.expectedCash, 23.5);
    assert.equal(detail.difference, -1.5);

    // A manager reopens this same session from the browser while a second
    // count from the old shift could still be in transit to the server.
    const pin = "142857";
    assert.equal((await api("manager-approval/pin", {pin})).status, 200);
    const verified = await api("manager-approval/verify", {
      pin, opType: "register.reopen", entityType: "register_session", entityId: shiftId, reason: "Recount drawer",
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    const reopen = await api("sessions/"+shiftId+"/reopen", {approvalToken: verified.data.approvalToken});
    assert.equal(reopen.status, 200, JSON.stringify(reopen.data));
    const resumed = (await status()).data.shift;
    assert.equal(resumed.id, shiftId);
    assert.equal(resumed.expectedCash, null);
    assert.ok(resumed.closeWindow && resumed.closeWindow !== closeWindow);
    assert.deepEqual(await call(close), posted);
    const fresh = {action: "close", key: randomUUID(), shiftId, amount: 22};
    assert.equal((await call(fresh)).status, 409);
    assert.equal((await call({...fresh, closeWindow})).status, 409);
    if (platform === "android") {
      assert.equal((await phone("till")).data.shift.closeWindow, resumed.closeWindow);
      const count = {key: randomUUID(), shiftId, counted: 22};
      assert.equal((await phone("close", count)).status, 409);
      assert.equal((await phone("close", {...count, closeWindow})).status, 409);
      const matched = await phone("close", {...count, closeWindow: resumed.closeWindow});
      assert.equal(matched.data.difference, 0, JSON.stringify(matched.data));
    } else {
      const matched = await call({...fresh, closeWindow: resumed.closeWindow});
      assert.equal(matched.data.difference, 0, JSON.stringify(matched.data));
    }

    if (platform === "android") {
      const direct = await phone("open", {drawer, amount: 20.5, denominations: opening});
      assert.equal(direct.data.expectedCash, null);
      const till = (await phone("till")).data;
      assert.equal(till.shift.blindCount, true);
      assert.deepEqual(till.denominationValues, menu.denominationValues);
      const count = {key: randomUUID(), shiftId: direct.data.id, counted: 22, denominations: closing, notes};
      assert.equal((await phone("close", {...count, counted: 1})).status, 400);
      const done = await phone("close", count);
      assert.equal(done.data.difference, 1.5);
      assert.deepEqual(await phone("close", count), done);
      assert.equal((await phone("close", {...count, notes: "Changed"})).status, 409);
    }

    // Older amount-only writers and a web owner race to close the next shift.
    // Exactly one request must own the final count and the loser's key must
    // never affect the next shift.
    const next = await call({action: "open", drawer, key: randomUUID(), amount: 5});
    const id = next.data.shiftId;
    const native = {action: "close", key: randomUUID(), shiftId: id, amount: 5};
    const web = {countRequestId: randomUUID(), countedCash: 5};
    const route = "sessions/"+id+"/close";
    const [installed, browser] = await Promise.all([call(native), api(route, web)]);
    assert.deepEqual([installed.status, browser.status].sort(), [200, 409]);
    const result = await call({action: "recover", key: native.key});
    assert.equal(result.data.action, installed.status === 200 ? "close" : "cancelled");
    assert.deepEqual(await call(native), installed);
    assert.deepEqual(await api(route, web), browser);
    const winner = installed.status === 200 ? native.key : web.countRequestId;
    const counts = await sql.query(`SELECT request_id AS op FROM register_reconciliations
      WHERE session_id=$1 AND business_id=$2 AND kind='closing'`, [id, businessId]);
    assert.deepEqual(counts.rows, [{op: winner}]);
    assert.equal((await status()).data.shift, null);
  } finally {
    if (previous) await sql.query("UPDATE pos_settings SET register_reconciliation_policy=$2 WHERE business_id=$1", [businessId, previous.policy]);
    else await sql.query("DELETE FROM pos_settings WHERE business_id=$1", [businessId]);
    if (config) await sql.query("UPDATE register_denomination_configs SET denominations=$2 WHERE business_id=$1", [businessId, JSON.stringify(config.denominations)]);
    else await sql.query("DELETE FROM register_denomination_configs WHERE business_id=$1", [businessId]);
  }
}

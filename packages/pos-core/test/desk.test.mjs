import test from "node:test";
import assert from "node:assert/strict";
import { DeskPanel } from "../dist/index.js";

test("whole Bengali request quantities retry once with the same identity after a lost response", async () => {
  const requests = [];
  const panel = new DeskPanel({
    key: () => String(requests.length),
    send: async body => {
      if (body.action === "status") return { demand: true, screens: [], alerts: [] };
      requests.push(body);
      if (requests.length === 1) throw Error("lost reply");
      return { saved: true };
    },
  }, true, () => {});
  await panel.refresh();
  panel.name = " চা ";
  for (const invalid of ["0", "-2", "১.০", "1e3", "0x10", "10000"]) {
    panel.quantity = invalid;
    await panel.request();
    assert.match(panel.error, /পূর্ণ সংখ্যা/);
  }
  assert.equal(requests.length, 0);
  panel.quantity = "১২";
  await panel.request();
  assert.equal(panel.menu, null);
  panel.setLanguage(false);
  assert.match(panel.error, /Refresh/);
  assert.equal(panel.quantity, "১২");
  panel.setLanguage(true);
  await panel.refresh();
  await panel.request();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[1].quantity, 12);
  assert.equal(panel.name, "");
  assert.match(panel.message, /সংরক্ষিত/);
});

test("the desk clears pairing codes when access is revoked or the code expires", async () => {
  let display = true;
  const panel = new DeskPanel({
    key: () => "unused",
    send: async body => body.action === "status"
      ? { display, alerts: [], screens: [] }
      : { code: "ABCDEFGH", expiresAt: new Date(Date.now() + 5000).toISOString() },
  }, false, () => {});
  await panel.refresh();
  await panel.pair();
  assert.equal(panel.code, "ABCDEFGH");
  panel.until = 0;
  panel.expire();
  assert.equal(panel.code, "");
  await panel.pair();
  display = false;
  await panel.refresh();
  assert.equal(panel.code, "");
});

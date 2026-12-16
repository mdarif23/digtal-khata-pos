import assert from "node:assert/strict";
import test from "node:test";
import { InstalledSession, DeviceAccessDenied } from "@ezpos/pos-core";

const branch = { businessId: 5, locationId: 3, terminalId: 2 };
const install = { installationId: "pc", installationKey: "protected", platform: "windows" };
const scope = { ...branch, userId: 7, destination: "shop-generation-3", installationId: "pc", platform: "windows" };
const login = { email: "test@example.test", password: "test" };
function setup() {
  let stored;
  const vault = {
    installation: async () => install,
    read: async () => structuredClone(stored),
    replace: async value => { stored = structuredClone(value); },
  };
  const time = { now: 100 };
  const snapshot = { ...scope, issuedAt: 5000, expiresAt: 6000, canSell: false, accessMode: "full",
    permissions: ["pos.view"], subscription: "active" };
  const reply = { sessionId: 2, accessToken: "short", refreshToken: "one", snapshot };
  const api = {
    origin: "https://shop.test",
    login: async input => { assert.deepEqual(input, { ...branch, ...install, ...login }); return reply; },
    refresh: async input => {
      assert.deepEqual(input, { ...branch, ...install, refreshToken: "one" });
      return { ...reply, refreshToken: "two" };
    },
    logout: async input => { assert.equal(input.refreshToken, "two"); },
  };
  const start = () => new InstalledSession(vault, api, () => time.now);
  return { vault, time, api, start, client: start(), snapshot };
}

test("only the snapshot leaves protected storage, rotation survives restart and logout preserves identity", async () => {
  const { client, start, vault, snapshot } = setup();
  assert.deepEqual(await client.signIn(branch, login), snapshot);
  assert.ok(!JSON.stringify(await vault.read()).includes("password"));
  assert.deepEqual(await start().refresh(), snapshot);
  assert.equal((await vault.read()).refreshToken, "two");
  await start().logout();
  assert.equal(await vault.read(), null);
  assert.deepEqual(await vault.installation(), install);
});

test("scope, destination, expiry and clock rollback block offline access until verification", async () => {
  const { client, start, time, api } = setup();
  await client.signIn(branch, login);
  for (const key of Object.keys(scope)) await assert.rejects(client.offline({ ...scope, [key]: null }), DeviceAccessDenied);
  time.now = 300;
  assert.equal((await client.offline(scope)).canSell, false);
  time.now = 299;
  await assert.rejects(start().offline(scope), DeviceAccessDenied);
  time.now = 301;
  await assert.rejects(start().offline(scope), DeviceAccessDenied);
  await client.refresh();
  time.now += 1000;
  await assert.rejects(start().offline(scope), DeviceAccessDenied);
  api.origin = "https://different.test";
  await assert.rejects(start().refresh(), DeviceAccessDenied);
});

test("a transport interruption retains work and a definitive refusal clears only the session", async () => {
  const { client, vault, api } = setup();
  await client.signIn(branch, login);
  api.refresh = async () => { throw new Error("offline"); };
  await assert.rejects(client.refresh(), /offline/);
  assert.equal((await client.offline(scope)).userId, 7);
  api.refresh = async () => { throw new DeviceAccessDenied(); };
  await assert.rejects(client.refresh(), DeviceAccessDenied);
  assert.equal(await vault.read(), null);
  await assert.rejects(client.offline(scope), DeviceAccessDenied);
});

test("a read-only plan, sale authority or an overlong grant cannot unlock offline checkout", async () => {
  for (const change of [{ canSell: true }, { expiresAt: 5001 + 4 * 3600000 }, { accessMode: "read_only" }]) {
    const { client, snapshot } = setup();
    Object.assign(snapshot, change);
    if (change.accessMode) await client.signIn(branch, login);
    else await assert.rejects(client.signIn(branch, login), DeviceAccessDenied);
    await assert.rejects(client.offline(scope), DeviceAccessDenied);
  }
});

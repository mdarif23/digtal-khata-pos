import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { counts, countScope } from "../src/platform/counts.ts";
import { encodeKey, target } from "../src/platform/target.ts";

const origin = "https://shop.example.test";
const s = {
  installationId: "install-1",
  platform: "android",
  destination: "cloud",
  userId: 4,
  businessId: 1,
  locationId: 7,
  terminalId: null,
};
const item = { id: 1, name: "Tea's best", quantity: "3" };
function open(file = ":memory:") {
  const db = new DatabaseSync(file);
  return {
    execSync: (q) => db.exec(q),
    runSync: (q, ...v) => db.prepare(q).run(...v),
    getAllSync: (q, ...v) => db.prepare(q).all(...v),
    close: () => db.close(),
  };
}

test("release builds accept HTTPS origins only", () => {
  assert.equal(target(origin + "/", false), origin);
  for (const x of [
    "",
    "https://host/path",
    "https://user@host",
    "http://10.0.2.2:15481",
    "http://127.0.0.1:3001",
    "http://shop.example.test",
  ])
    assert.throws(() => target(x, false));
  assert.throws(() => target("http://shop.example.test", true));
  assert.equal(target("http://10.0.2.2:15481", true), "http://10.0.2.2:15481");
});

test("installation material uses the shared 32-byte base64url format", () => {
  for (let i = 0; i < 60; i++) {
    const input = randomBytes(32);
    assert.equal(encodeKey(input), input.toString("base64url"));
  }
  assert.throws(() => encodeKey(randomBytes(31)));
});

test("SQLite drafts survive reopen, preserve zero and replace a count without changing stock", () => {
  const dir = mkdtempSync(join(tmpdir(), "ezpos-reader-"));
  const file = join(dir, "test.sqlite");
  const scope = countScope(origin, s);
  let db = open(file);
  try {
    counts(db, scope).save(item, "0");
    db.close();
    db = open(file);
    const saved = counts(db, scope);
    assert.equal(saved.list()[0].counted, "0");
    saved.save(item, "১২.৫");
    assert.deepEqual(
      saved.list().map((x) => ({ ...x })),
      [{ ...item, counted: "12.5" }],
    );
    saved.remove(1);
    assert.equal(saved.list().length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("operator, branch, tenant, installation and accepting server each isolate the count", () => {
  const db = open();
  try {
    const a = counts(db, countScope(origin, s));
    a.save(item, "5");
    for (const key of [
      "destination",
      "installationId",
      "userId",
      "businessId",
      "locationId",
    ]) {
      const b = counts(db, countScope(origin, { ...s, [key]: s[key] + 1 }));
      assert.deepEqual(b.list(), []);
      b.remove(item.id);
    }
    assert.deepEqual(counts(db, countScope(origin + "/other", s)).list(), []);
    assert.equal(a.list().length, 1);
    assert.throws(() => countScope(origin, { ...s, terminalId: 2 }));
  } finally {
    db.close();
  }
});

test("invalid quantities or failed writes leave the last confirmed count intact", () => {
  const db = open();
  try {
    const a = counts(db, countScope(origin, s));
    a.save(item, "2");
    for (const q of ["", "-4", "1.2222", "1e4", "1,2", "Infinity"])
      assert.throws(() => a.save(item, q));
    db.execSync("PRAGMA query_only=ON");
    assert.throws(() => a.save(item, "5"));
    assert.equal(a.list()[0].counted, "2");
  } finally {
    db.close();
  }
});

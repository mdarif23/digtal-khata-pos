// Guest-only continuity check. Never seed an existing register.
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const [file, mode] = process.argv.slice(2);
assert.equal(process.env.COMPUTERNAME, "D04LAB");
assert.equal(process.env.USERNAME.toLowerCase(), "d04test");
assert.equal(file, process.env.APPDATA + "\\ezPos D01 Lab\\register.sqlite");
assert(["seed", "read"].includes(mode));
assert(require("node:fs").existsSync(file));
const db = new DatabaseSync(file, { readOnly: mode !== "seed" });
try {
  for (const table of ["receipts", "grants", "cache"]) {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM " + table).get().n, 0);
  }
  const frozen = JSON.stringify({
    kind: "sale", version: 1, scope: "D06", destination: "ezpos://register/api",
    payload: { idempotencyKey: "d06-test-001", items: [{ variantId: 1, quantity: 1 }],
      payments: [{ method: "cash", amount: 10 }] },
  });
  if (mode === "seed") {
    db.exec("BEGIN IMMEDIATE");
    try {
      assert.equal(db.prepare("SELECT COUNT(*) n FROM operations").get().n, 0);
      db.exec("CREATE TABLE d04_probe(id TEXT PRIMARY KEY); INSERT INTO d04_probe VALUES('vm-only')");
      db.prepare("INSERT INTO operations VALUES(?,?,?,?,?,?)").run("D06", "d06-test-001", "sent", frozen, "[]", Date.now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const ops = db.prepare("SELECT scope,id,state,record,cart FROM operations").all();
  assert.equal(ops.length, 1);
  assert.deepEqual({ ...ops[0] }, { scope: "D06", id: "d06-test-001", state: "sent", record: frozen, cart: "[]" });
  assert.equal(db.prepare("SELECT id FROM d04_probe").get().id, "vm-only");
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  console.log("SQLite " + mode + " OK, marker and unresolved payment intact, zero receipts");
} finally {
  db.close();
}

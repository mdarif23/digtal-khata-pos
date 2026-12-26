// Guest-only continuity check. Never seed an existing register.
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const [file, mode] = process.argv.slice(2);
assert.equal(process.env.COMPUTERNAME, "D04LAB");
assert.equal(process.env.USERNAME.toLowerCase(), "d04test");
assert.equal(file, process.env.APPDATA + "\\ezPos D01 Lab\\register.sqlite");
assert(require("node:fs").existsSync(file));
const db = new DatabaseSync(file, { readOnly: mode !== "seed" });
try {
  for (const table of ["operations", "receipts", "grants", "cache"]) {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM " + table).get().n, 0);
  }
  if (mode === "seed") {
    db.exec("CREATE TABLE d04_probe(id TEXT PRIMARY KEY); INSERT INTO d04_probe VALUES('vm-only')");
  }
  assert.equal(db.prepare("SELECT id FROM d04_probe").get().id, "vm-only");
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  console.log("SQLite " + mode + " OK, marker intact, no sales");
} finally {
  db.close();
}

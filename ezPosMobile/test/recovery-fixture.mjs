import assert from "node:assert/strict";
import { backup } from "node:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { open } from "./allowance-fixture.mjs";

// Integration fixture only. No credentials in a snapshot and no network
// transport on the copy. The original closes before the copy opens.
export async function snapshotPending(t, request, ticket, payment) {
  const folder = mkdtempSync(join(tmpdir(), "ezpos-restore-"));
  const copy = join(folder, "recovery.db");
  let restored;
  t.after(() => {
    restored?.db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const source = open(join(folder, "original.db"));
  let started;
  try {
    source.db.exec("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0");
    const ledger = source.ledger("pilot", ticket.scope);
    ledger.begin(request);
    ledger.accept(ticket);
    ledger.sell(request.key, payment.cash, () => payment.at);
    started = performance.now();
    await backup(source.db, copy);
  } finally {
    source.db.close();
  }
  restored = open(copy);
  assert.equal(
    restored.db.prepare("PRAGMA integrity_check").get().integrity_check,
    "ok",
  );
  const local = restored.ledger("pilot", ticket.scope);
  const rows = local.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "pending");
  assert.deepEqual(rows[0].payment, payment);
  assert.deepEqual(rows[0].request, request);
  assert.equal(
    restored.db
      .prepare("SELECT remaining FROM android_budget WHERE op=?")
      .get(request.key).remaining,
    0,
  );
  assert.throws(() => local.sell(request.key, payment.cash, () => payment.at));
  assert.deepEqual(restored.ledger("replacement", ticket.scope).list(), []);
  t.diagnostic(
    "SQLite backup and validation " +
      Math.ceil(performance.now() - started) +
      " ms, " +
      statSync(copy).size +
      " bytes",
  );
  return local;
}

// Isolated integration drill only. The generated archives are disposable and the key never leaves this process.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, unlink } from "node:fs/promises";
import assert from "node:assert/strict";
import { backup, protect, restore, qualifyRecovery } from "./recovery.mjs";
const { Client } = createRequire(
  new URL("../ezPosBackend/package.json", import.meta.url),
)("pg");
const { PGHOST, PGPORT, EZPOS_PG_BIN: bin } = process.env;
if (
  process.env.INTEGRATION_TESTS !== "1" ||
  PGHOST !== "127.0.0.1" ||
  !PGPORT ||
  !bin ||
  !isAbsolute(bin) ||
  process.env.EZPOS_REPORT_BACKUP === "true"
)
  throw Error(
    "Use a dedicated local integration cluster with backup reporting disabled.",
  );
const key = randomBytes(32).toString("hex");
const fields = {
  sales:
    "id,business_id,location_id,invoice_number,sync_uuid,idempotency_key,final_total,due_amount,status,synced_at",
  sale_payments: "id,business_id,sale_id,payment_method,amount",
  sale_refunds:
    "id,business_id,sale_id,refund_total,status,receivable_reduction",
  inventory_stock:
    "id,business_id,location_id,variant_id,quantity,reserved_quantity",
  inventory_batches:
    "id,business_id,location_id,variant_id,quantity_remaining,batch_number,expiry_date",
  serial_numbers: "id,business_id,location_id,variant_id,serial_number,status",
  register_sessions:
    "id,business_id,opening_cash,expected_cash,counted_cash,difference,status",
  register_transactions: "id,business_id,session_id,type,amount",
  store_delivery: "id,needs_review,confirmed_at,remote_posting",
  cash_delivery: "origin,needs_review,confirmed_at,remote_refund,remote_void",
  shift_history:
    "event_id,business_id,location_id,session_id,register_id,category,evidence",
  shift_delivery: "event_id,received_at",
  sync_outbox:
    "event_id,business_id,location_id,entity_id,state,receipt,document",
  sync_inbox: "event_id,business_id,location_id,entity_id,digest,receipt",
  accepted_receipts:
    "origin_uuid,business_id,store_invoice,cloud_invoice,digest",
  sale_payment_intents:
    "id,business_id,sale_id,status,amount,captured_sale_payment_id",
  pos_card_checkouts:
    "checkout_id,business_id,location_id,status,sale_id,amount",
};
async function connect(database) {
  const c = new Client({ database, host: PGHOST, port: Number(PGPORT) });
  await c.connect();
  await c.query("SET TIME ZONE 'UTC'");
  return c;
}
async function evidence(c) {
  const proof = {};
  const included = { ...fields };
  for (const [table, columns] of Object.entries({
    offline_operation_receipts:
      "operation_id,business_id,location_id,terminal_id,fingerprint,result",
    android_offline_grants:
      "op,business_id,location_id,terminal_id,shift_id,state,sale_id,poisha,basket",
  })) {
    if ((await c.query("SELECT to_regclass($1) AS name", [table])).rows[0].name)
      included[table] = columns;
  }
  for (const [table, columns] of Object.entries(included)) {
    const {
      rows: [row],
    } =
      await c.query(`SELECT count(*)::int n,sha256(convert_to(coalesce(string_agg(line,'' ORDER BY line COLLATE "C"),''),'UTF8')) AS hash FROM
    (SELECT row_to_json(r)::text AS line FROM (SELECT ${columns} FROM ${table}) r) s`);
    proof[table] = [row.n, row.hash.toString("hex")];
  }
  proof.pending = (
    await c.query(
      `SELECT count(*)::int
       +(SELECT count(*)::int FROM cash_delivery WHERE confirmed_at IS NULL)
       +(SELECT count(*)::int FROM store_delivery WHERE confirmed_at IS NULL)
       +(SELECT count(*)::int FROM shift_history h LEFT JOIN shift_delivery d USING(event_id) WHERE d.event_id IS NULL)
       AS n FROM sync_outbox WHERE state<>'acknowledged'`,
    )
  ).rows[0].n;
  return proof;
}
async function cloudDump(file, c) {
  const {
    rows: [row],
  } = await c.query("SELECT pg_export_snapshot() AS id");
  const child = spawn(
    join(bin, process.platform === "win32" ? "pg_dump.exe" : "pg_dump"),
    [
      "-w",
      "-Fc",
      "--snapshot",
      row.id,
      "--no-owner",
      "--no-privileges",
      "ezpos_test",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  await Promise.all([
    protect(child.stdout, file, key),
    new Promise((ok, fail) => {
      child.once("error", fail);
      child.once("close", (code) =>
        code === 0 ? ok() : fail(Error("pg_dump failed")),
      );
    }),
  ]);
}
for (const kind of ["store", "cloud"]) {
  const source = kind === "store" ? "ezpos_stage_lan" : "ezpos_test";
  const target =
    "ezpos_recovery_" + kind + "_" + randomBytes(6).toString("hex");
  const file = join(
    await mkdtemp(join(tmpdir(), "ezpos-rehearsal-")),
    kind + ".enc",
  );
  const live = await connect(source);
  let copy;
  try {
    await live.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    assert.equal(
      (await live.query("SELECT profile FROM store_runtime WHERE singleton"))
        .rows[0].profile,
      kind,
    );
    const identity = (
      await live.query("SELECT fingerprint FROM store_runtime WHERE singleton")
    ).rows[0].fingerprint;
    const original = await evidence(live);
    const start = performance.now();
    if (kind === "store") await backup(file, key, source);
    else await cloudDump(file, live);
    await live.query("COMMIT");
    const dumped = performance.now();
    await restore(file, key, target);
    const review =
      kind === "store"
        ? (await qualifyRecovery(file, key, target, identity)).checks
        : null;
    copy = await connect(target);
    assert.equal(
      (await copy.query("SHOW default_transaction_read_only")).rows[0]
        .default_transaction_read_only,
      "on",
    );
    assert.equal(
      (
        await copy.query(
          "SELECT count(*)::int n FROM pos_terminals WHERE station_hash IS NOT NULL OR secret_hash IS NOT NULL",
        )
      ).rows[0].n,
      0,
    );
    assert.deepEqual(await evidence(copy), original);
    // Even a matching receipt must be impossible to submit from the quarantined copy.
    assert.ok(original.sales[0] > 0);
    await assert.rejects(
      copy.query("UPDATE sales SET status=status WHERE false"),
      (e) => e.code === "25006",
    );
    console.log(
      JSON.stringify({
        kind,
        target,
        review,
        dumpMs: Math.round(dumped - start),
        restoreAndVerifyMs: Math.round(performance.now() - dumped),
        counts: Object.fromEntries(
          Object.entries(original).map(([k, v]) => [
            k,
            Array.isArray(v) ? v[0] : v,
          ]),
        ),
      }),
    );
    await unlink(file);
    if (kind === "store") await unlink(file + ".source.json");
  } finally {
    await live.end();
    if (copy) await copy.end();
  }
}

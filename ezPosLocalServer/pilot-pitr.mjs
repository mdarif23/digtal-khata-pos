// Opt-in crossMode test fixture. Starts only clusters created here, always
// with new credentials. No external database URL, backup or data path as input.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  appendFileSync,
  writeFileSync,
  unlinkSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  archiveWal,
  baseBackup,
  mirrorArchive,
  recoverFile,
} from "./archive.mjs";

const { Client } = createRequire(
  new URL("../ezPosBackend/package.json", import.meta.url),
)("pg");
export function createPilotCluster() {
  const bin = process.env.EZPOS_PG_BIN,
    port = Number(process.env.EZPOS_PITR_TEST_PORT);
  assert.equal(process.env.INTEGRATION_TESTS, "1");
  assert.ok(
    bin &&
      isAbsolute(bin) &&
      Number.isInteger(port) &&
      port >= 49152 &&
      port <= 65535,
  );
  const standbyHome = process.env.EZPOS_TEST_STANDBY_ROOT;
  const archiveHome = process.env.EZPOS_TEST_ARCHIVE_ROOT;
  if (archiveHome) {
    assert.ok(
      isAbsolute(archiveHome) &&
        !standbyHome &&
        !process.env.EZPOS_TEST_STANDBY_PORT,
    );
  }
  const standbyPort = Number(process.env.EZPOS_TEST_STANDBY_PORT);
  if (standbyHome || process.env.EZPOS_TEST_STANDBY_PORT) {
    assert.ok(
      standbyHome &&
        isAbsolute(standbyHome) &&
        Number.isInteger(standbyPort) &&
        standbyPort >= 49152 &&
        standbyPort <= 65535 &&
        standbyPort !== port,
    );
  }
  const root = mkdtempSync(join(tmpdir(), "ezpos-pitr-"));
  console.log("Disposable PITR lab", root);
  const recoveryRoot = archiveHome
    ? mkdtempSync(join(archiveHome, "ezpos-archive-"))
    : root;
  const folder = (name, parent = root) => {
    const path = join(parent, name);
    mkdirSync(path);
    return path;
  };
  const source = folder("source"),
    target = standbyHome
      ? mkdtempSync(join(standbyHome, "ezpos-standby-"))
      : folder("replacement", recoveryRoot),
    archive = folder("archive"),
    mirror = folder("mirror", recoveryRoot);
  const stale = archiveHome ? folder("stale", recoveryRoot) : null;
  if (archiveHome) console.log("Disposable archive recovery", recoveryRoot);
  if (standbyHome) console.log("Disposable standby", target);
  const secret = randomBytes(24).toString("hex"),
    key = randomBytes(32).toString("hex");
  const host = "127.0.0.1";
  const env = {
    ...process.env,
    PGPASSWORD: secret,
    PGPORT: String(port),
    PGHOST: host,
    PGUSER: "postgres",
    PGDATABASE: "postgres",
  };
  const url =
    "postgresql://postgres:" + secret + "@" + host + ":" + port + "/ezpos_test";
  const pg = (name, args) =>
    execFileSync(
      join(bin, name + (process.platform === "win32" ? ".exe" : "")),
      args,
      { windowsHide: true, env, stdio: "ignore", timeout: 120000 },
    );
  const password = join(root, "pgpass");
  writeFileSync(password, secret + "\n", { mode: 0o600, flag: "wx" });
  try {
    pg("initdb", [
      "-D",
      source,
      "-U",
      "postgres",
      "-E",
      "UTF8",
      "--locale=C",
      "--auth=scram-sha-256",
      "--pwfile=" + password,
    ]);
  } finally {
    unlinkSync(password);
  }
  appendFileSync(
    join(source, "postgresql.conf"),
    "\nlisten_addresses='127.0.0.1'\nport=" +
      port +
      (standbyHome ? "\nsynchronous_commit='remote_apply'" : "") +
      "\nwal_keep_size='512MB'\ncheckpoint_completion_target=0.1\ncheckpoint_timeout='60s'\n",
  );
  if (archiveHome) {
    const node = process.execPath.replaceAll("\\", "/");
    const helper = fileURLToPath(
      new URL("./archive.mjs", import.meta.url),
    ).replaceAll("\\", "/");
    for (const path of [node, helper])
      assert.match(path, /^[A-Za-z0-9 _.:/()-]+$/);
    Object.assign(env, {
      EZPOS_ARCHIVE_DIR: archive,
      EZPOS_ARCHIVE_KEY: key,
      EZPOS_ARCHIVE_MIRROR: mirror,
      EZPOS_WAL_REQUIRE_MIRROR: "true",
    });
    // No key material in postgresql.conf or the command line.
    appendFileSync(
      join(source, "postgresql.conf"),
      `\narchive_mode=on\narchive_command='"${node}" "${helper}" archive "%f" "%p"'\n`,
    );
  }
  let active,
    standbyRunning = false;
  function start(path) {
    assert.ok(
      !active && path && (path === source || path === target || path === stale),
    );
    active = path;
    try {
      pg("pg_ctl", ["-D", path, "-l", path + ".log", "-w", "start"]);
    } catch (e) {
      console.error(readFileSync(path + ".log", "utf8").slice(-800));
      throw e;
    }
  }
  function stop() {
    if (standbyRunning && existsSync(join(target, "postmaster.pid")))
      pg("pg_ctl", ["-D", target, "-m", "fast", "-w", "stop"]);
    standbyRunning = false;
    if (!active) return;
    if (existsSync(join(active, "postmaster.pid")))
      pg("pg_ctl", ["-D", active, "-m", "fast", "-w", "stop"]);
    assert.ok(!existsSync(join(active, "postmaster.pid")));
    active = undefined;
  }
  async function query(sql, db = "postgres", dbPort = port) {
    const c = new Client({
      connectionString: url.replace(
        ":" + port + "/ezpos_test",
        ":" + dbPort + "/" + db,
      ),
    });
    await c.connect();
    try {
      return (await c.query(sql)).rows;
    } finally {
      await c.end();
    }
  }
  const proof = async (dbPort = port) => {
    const result = {};
    for (const db of ["ezpos_stage_cloud", "ezpos_stage_lan"]) {
      result[db] = {};
      for (const table of [
        "sales",
        "sale_items",
        "sale_payments",
        "sale_refunds",
        "inventory_stock",
        "inventory_batches",
        "serial_numbers",
        "register_sessions",
        "register_transactions",
        "sync_inbox",
        "sync_outbox",
        "accepted_receipts",
        "store_budget",
        "store_cases",
        "cash_holds",
      ]) {
        const [hash] = await query(
          "SELECT count(*)::int n,encode(sha256(convert_to(coalesce(string_agg(line,'' ORDER BY line COLLATE \"C\"),''),'UTF8')),'hex') digest FROM (SELECT row_to_json(t)::text line FROM " +
            table +
            " t) r",
          db,
          dbPort,
        );
        result[db][table] = hash;
      }
    }
    return result;
  };
  async function waitFor(label, condition, timeout = 30000) {
    const deadline = performance.now() + timeout;
    while (!(await condition())) {
      assert.ok(performance.now() < deadline, "Timed out waiting for " + label);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const replicaQuery = (sql) => query(sql, "postgres", standbyPort);
  let replayStart;
  async function streamingBase() {
    await query("CREATE EXTENSION pg_walinspect");
    // The clone is built before any sales and before synchronous writes
    // are required. It has only the lab's fresh random credentials.
    pg("pg_basebackup", [
      "-w",
      "-D",
      target,
      "--wal-method=stream",
      "--checkpoint=fast",
    ]);
    appendFileSync(
      join(target, "postgresql.conf"),
      "\nprimary_conninfo='host=127.0.0.1 port=" +
        port +
        " user=postgres application_name=pilot_standby'\n",
    );
    writeFileSync(join(target, "standby.signal"), "", { flag: "wx" });
    standbyRunning = true;
    pg("pg_ctl", [
      "-D",
      target,
      "-l",
      target + ".log",
      "-o",
      "-p " + standbyPort,
      "-w",
      "start",
    ]);
    assert.equal(
      (await replicaQuery("SELECT pg_is_in_recovery() AS standby"))[0].standby,
      true,
    );
    appendFileSync(
      join(source, "postgresql.conf"),
      "\nsynchronous_standby_names='FIRST 1 (pilot_standby)'\n",
    );
    pg("pg_ctl", ["-D", source, "reload"]);
    await waitFor(
      "synchronous streaming",
      async () =>
        (
          await query(
            "SELECT 1 FROM pg_stat_replication WHERE application_name='pilot_standby' AND state='streaming' AND sync_state='sync'",
          )
        ).length === 1,
    );
    assert.equal(
      (await query("SHOW synchronous_commit"))[0].synchronous_commit,
      "remote_apply",
    );

    replayStart = (
      await query("SELECT pg_current_wal_insert_lsn()::text AS pos")
    )[0].pos;
    // A readiness check alone cannot prove the primary waits for remote
    // replay. Pause the test receiver and observe a real commit waiting.
    await replicaQuery("SELECT pg_wal_replay_pause()");
    let probe;
    try {
      await waitFor(
        "paused replay",
        async () =>
          (
            await replicaQuery(
              "SELECT pg_get_wal_replay_pause_state() AS state",
            )
          )[0].state === "paused",
      );
      probe = query("CREATE TABLE pilot_durability_probe(id int)");
      await waitFor(
        "commit blocked on synchronous replication",
        async () =>
          (
            await query(
              "SELECT 1 FROM pg_stat_activity WHERE datname='postgres' AND wait_event='SyncRep' AND query LIKE 'CREATE TABLE pilot_durability_probe%'",
            )
          ).length === 1,
      );
    } finally {
      await replicaQuery("SELECT pg_wal_replay_resume()");
      if (probe) await probe;
    }
    assert.ok(
      (
        await replicaQuery(
          "SELECT to_regclass('pilot_durability_probe') AS probe",
        )
      )[0].probe,
    );
    console.log("STANDBY_READY", {
      commitWaitObserved: true,
      mode: "remote_apply",
    });
  }

  async function failover(before, pending, queue) {
    // A flush position may point into a partial page record. Compare the
    // last completed transaction record against the replay position, then
    // independently compare all checkout data before allowing promotion.
    assert.match(replayStart, /^[0-9A-F]+\/[0-9A-F]+$/);
    const [{ wal, flushed }] = await query(`SELECT max(end_lsn)::text AS wal,
      pg_current_wal_flush_lsn()::text AS flushed
      FROM pg_get_wal_records_info('${replayStart}'::pg_lsn,pg_current_wal_flush_lsn())
      WHERE resource_manager='Transaction' AND record_type IN ('COMMIT','COMMIT_PREPARED')`);
    assert.match(wal, /^[0-9A-F]+\/[0-9A-F]+$/);
    fencePrimary();
    await requireReplay(wal, flushed);
    await promote(before, pending, queue, wal);
  }

  function fencePrimary() {
    assert.equal(active, source);
    // No archive switch, clean shutdown checkpoint or final copy.
    // Check the replay position only AFTER the original is fenced.
    pg("pg_ctl", ["-D", source, "-m", "immediate", "-w", "stop"]);
    active = undefined;
    assert.ok(!existsSync(join(source, "postmaster.pid")));
    writeFileSync(
      join(source, "pg_hba.conf"),
      "host all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n",
    );
  }

  async function requireReplay(wal, flushed) {
    assert.equal(active, undefined);
    assert.ok(!existsSync(join(source, "postmaster.pid")));
    assert.match(wal, /^[0-9A-F]+\/[0-9A-F]+$/);
    const [status] = await replicaQuery(
      "SELECT pg_is_in_recovery() AS standby,pg_last_wal_replay_lsn()::text AS replayed,pg_last_wal_receive_lsn()::text AS received,pg_last_wal_replay_lsn()>='" +
        wal +
        "'::pg_lsn AS covered",
    );
    console.log(
      "STANDBY_WAL",
      JSON.stringify({ lastCommit: wal, flushed, ...status }),
    );
    assert.ok(
      status.standby && status.covered,
      "Recovery gap. Keep both APIs stopped.",
    );
  }

  async function promote(before, pending, queue, wal) {
    assert.deepEqual(await proof(standbyPort), before);
    pg("pg_ctl", ["-D", target, "-w", "promote"]);
    await waitFor(
      "promotion",
      async () =>
        !(await replicaQuery("SELECT pg_is_in_recovery() AS standby"))[0]
          .standby,
    );
    // Move the isolated test endpoint only after promotion. Clients cannot
    // reconnect to the old cluster, even if someone restarts it by mistake.
    pg("pg_ctl", ["-D", target, "-m", "fast", "-w", "stop"]);
    standbyRunning = false;
    start(target);
    const [check] = await query(
      "SELECT pg_is_in_recovery() AS standby, current_setting('data_directory') AS path",
    );
    assert.equal(check.standby, false);
    assert.equal(
      check.path.replaceAll("\\", "/").toLowerCase(),
      target.replaceAll("\\", "/").toLowerCase(),
    );
    assert.deepEqual(await proof(), before);
    assert.equal((await query(queue, "ezpos_stage_lan"))[0].n, pending);
    console.log(
      "STANDBY_EVIDENCE",
      JSON.stringify({
        wal,
        covered: true,
        shop: before.ezpos_stage_lan.sales.n,
        cloud: before.ezpos_stage_cloud.sales.n,
        pending,
        immediateStop: true,
      }),
    );
  }
  async function disconnectStandby() {
    // Only the new lab primary. Keep SQL available to the checkout and
    // observer while preventing the receiver from reconnecting.
    const rules = join(source, "pg_hba.conf");
    writeFileSync(
      rules,
      "host replication all 127.0.0.1/32 reject\n" +
        readFileSync(rules, "utf8"),
    );
    pg("pg_ctl", ["-D", source, "reload"]);
    assert.deepEqual(
      await query(
        "SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_replication WHERE application_name='pilot_standby'",
      ),
      [{ stopped: true }],
    );
    await waitFor(
      "disconnected standby",
      async () =>
        !(await query("SELECT 1 FROM pg_stat_replication")).length &&
        !(await replicaQuery("SELECT 1 FROM pg_stat_wal_receiver")).length,
    );
  }

  function restoreFrom(stage) {
    const from = stage.replaceAll("\\", "/");
    assert.ok(!/['"%&!]/.test(from));
    const command =
      process.platform === "win32"
        ? 'copy /Y "' + stage + '\\%f" "%p" >NUL'
        : 'cp "' + from + '/%f" "%p"';
    return "\nrestore_command='" + command.replaceAll("\\", "\\\\") + "'\n";
  }

  // This fixture produces a short gap spanning at most two adjacent files.
  // Record the source identity and required range while the observer can still
  // query it. Never treat these files as completed, routinely archived WAL.
  async function requiredLog(wal) {
    const [{ pos }] = await replicaQuery(
      "SELECT pg_last_wal_replay_lsn()::text AS pos",
    );
    assert.match(pos, /^[0-9A-F]+\/[0-9A-F]+$/);
    const [log] = await query(`SELECT system_identifier::text AS system,
      pg_walfile_name('${pos}'::pg_lsn + 1) AS first, pg_walfile_name('${wal}') AS last,
      pg_wal_lsn_diff('${wal}','${pos}') BETWEEN 1 AND pg_size_bytes(current_setting('wal_segment_size')) AS bounded
      FROM pg_control_system()`);
    assert.ok(log.bounded);
    return log;
  }

  async function recoverStoppedLog(log) {
    assert.ok(
      !active && standbyRunning && !existsSync(join(source, "postmaster.pid")),
    );
    const [standby] = await replicaQuery(
      "SELECT system_identifier::text AS system,pg_is_in_recovery() AS recovering FROM pg_control_system()",
    );
    assert.ok(standby.recovering && standby.system === log.system);
    const stage = folder("salvaged");
    const segments = new Set([log.first, log.last]);
    for (const name of segments) {
      assert.match(name, /^[0-9A-F]{24}$/);
      await archiveWal(archive, key, name, join(source, "pg_wal", name));
      await recoverFile(archive, key, name, join(stage, name));
    }
    // PostgreSQL must replay the staged files without a streaming connection.
    // Keep the standby read-only until the original receipt is verified.
    pg("pg_ctl", ["-D", target, "-m", "fast", "-w", "stop"]);
    appendFileSync(
      join(target, "postgresql.conf"),
      "\nprimary_conninfo=''\n" + restoreFrom(stage),
    );
    pg("pg_ctl", [
      "-D",
      target,
      "-l",
      target + ".log",
      "-o",
      "-p " + standbyPort,
      "-w",
      "start",
    ]);
    assert.equal(
      (await replicaQuery("SELECT 1 FROM pg_stat_wal_receiver")).length,
      0,
    );
    console.log(
      "CHECKOUT_LOG_STAGED",
      JSON.stringify({ segments: segments.size, sourceStopped: true }),
    );
  }

  // Stop the disposable primary while the real sale is blocked waiting for
  // synchronous replay. The cashier has no receipt yet. The standby must
  // recover the exact transaction before either API is allowed to reopen.
  async function crashDuringSale(
    key,
    issue,
    stopShop,
    priorIfDisconnected,
    salvage = false,
  ) {
    assert.ok(standbyRunning && replayStart && active === source);
    assert.ok(!salvage || priorIfDisconnected);
    assert.match(key, /^[a-f0-9-]{36}$/);
    const db = "ezpos_stage_lan";
    const gate = new Client({
      connectionString: url.replace("/ezpos_test", "/" + db),
    });
    await gate.connect();
    let surviving,
      writer,
      response,
      settled = false;
    try {
      // Keep the API's normal authentication and request flow. Block only
      // the insert long enough to identify the transaction and inject the fault.
      await gate.query("BEGIN");
      await gate.query("LOCK TABLE sales IN SHARE MODE");
      response = issue()
        .then(
          (r) => r.status,
          () => null,
        )
        .finally(() => {
          settled = true;
        });
      await waitFor("checkout writer", async () => {
        const rows = await query(
          `SELECT a.pid,a.backend_xid::text AS xid FROM pg_locks l
          JOIN pg_stat_activity a USING(pid) WHERE l.relation='sales'::regclass
          AND a.datname=current_database() AND l.mode='RowExclusiveLock' AND NOT l.granted`,
          db,
        );
        assert.ok(rows.length <= 1);
        writer = rows[0];
        return !!writer;
      });
      if (priorIfDisconnected) {
        await disconnectStandby();
        surviving = await proof(standbyPort);
        assert.equal(surviving[db].sales.n, 2);
        assert.equal(surviving.ezpos_stage_cloud.sales.n, 1);
      } else {
        await replicaQuery("SELECT pg_wal_replay_pause()");
        await waitFor(
          "paused checkout replay",
          async () =>
            (
              await replicaQuery(
                "SELECT pg_get_wal_replay_pause_state() AS state",
              )
            )[0].state === "paused",
        );
      }
    } finally {
      await gate.query("ROLLBACK");
      await gate.end();
    }
    const pid = Number(writer.pid);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    await waitFor("checkout waiting at commit", async () => {
      assert.ok(!settled, "Cashier received a premature response");
      const [row] = await query(
        "SELECT wait_event,backend_xid::text AS xid FROM pg_stat_activity WHERE pid=" +
          pid,
      );
      if (row?.wait_event !== "SyncRep") return false;
      writer.xid ??= row.xid;
      return true;
    });
    assert.match(writer.xid, /^\d+$/);
    assert.match(replayStart, /^[0-9A-F]+\/[0-9A-F]+$/);
    const [commit] =
      await query(`SELECT end_lsn::text AS wal,pg_current_wal_flush_lsn()::text AS flushed
      FROM pg_get_wal_records_info('${replayStart}'::pg_lsn,pg_current_wal_flush_lsn())
      WHERE resource_manager='Transaction' AND record_type='COMMIT' AND xid::text='${writer.xid}'`);
    assert.ok(commit, "Missing checkout commit");
    const { wal, flushed } = commit;
    assert.match(wal, /^[0-9A-F]+\/[0-9A-F]+$/);
    const log = salvage ? await requiredLog(wal) : undefined;
    if (!priorIfDisconnected)
      await waitFor(
        "received, unreplayed checkout",
        async () =>
          (
            await replicaQuery(
              `SELECT pg_last_wal_receive_lsn()>='${wal}' AND pg_last_wal_replay_lsn()<'${wal}' AS ready`,
            )
          )[0].ready,
      );
    assert.equal(settled, false);
    const start = performance.now();
    fencePrimary();
    await stopShop();
    const status = await response;
    assert.ok(
      status === null || status >= 500,
      "Unexpected checkout acknowledgement",
    );
    await assert.rejects(requireReplay(wal, flushed), /Recovery gap/);
    const sale = () =>
      query(
        `SELECT s.id,s.invoice_number,s.sync_uuid,o.event_id,r.digest,
      p.amount::float8 AS paid,i.quantity::float8 AS units
      FROM sales s JOIN sync_outbox o ON o.kind='sale' AND o.local_id=s.id
      JOIN accepted_receipts r ON r.sale_id=s.id
      JOIN sale_payments p ON p.sale_id=s.id JOIN sale_items i ON i.sale_id=s.id
      WHERE s.idempotency_key='${key}' AND s.synced_at IS NULL AND p.payment_method='cash'`,
        db,
        standbyPort,
      );
    assert.equal((await sale()).length, 0);
    if (priorIfDisconnected) {
      const [gap] = await replicaQuery(
        `SELECT pg_is_in_recovery() AND pg_last_wal_receive_lsn()<'${wal}'
          AND pg_last_wal_replay_lsn()<'${wal}' AS missing`,
      );
      assert.equal(gap.missing, true);
      await assert.rejects(
        replicaQuery("CREATE TABLE pilot_write_probe(id int)"),
        { code: "25006" },
      );
      assert.deepEqual(
        await query(
          `SELECT id FROM sales WHERE idempotency_key='${key}'`,
          db,
          standbyPort,
        ),
        [],
      );
      assert.deepEqual(
        await query(
          `SELECT s.sync_uuid,s.invoice_number FROM sales s
         JOIN accepted_receipts r ON r.sale_id=s.id
         JOIN sale_payments p ON p.sale_id=s.id AND p.payment_method='cash' AND p.amount=100
         JOIN sync_outbox o ON o.kind='sale' AND o.local_id=s.id AND o.state<>'acknowledged'
         WHERE s.synced_at IS NULL`,
          db,
          standbyPort,
        ),
        [priorIfDisconnected],
      );
      assert.deepEqual(await proof(standbyPort), surviving);
      console.log(
        "CHECKOUT_HELD",
        JSON.stringify({
          status,
          missingCommit: true,
          readOnly: true,
          shop: surviving[db].sales.n,
          cloud: surviving.ezpos_stage_cloud.sales.n,
          pending: 1,
          unresolved: 1,
        }),
      );
      if (!log) return { blocked: true };
      await recoverStoppedLog(log);
    } else {
      await replicaQuery("SELECT pg_wal_replay_resume()");
    }
    await waitFor(
      "checkout replay after primary failure",
      async () =>
        (
          await replicaQuery(
            `SELECT pg_last_wal_replay_lsn()>='${wal}' AS covered`,
          )
        )[0].covered,
    );
    await requireReplay(wal, flushed);
    const rows = await sale();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].paid, 100);
    assert.equal(rows[0].units, 1);
    const before = await proof(standbyPort);
    assert.equal(before.ezpos_stage_lan.sales.n, 3);
    assert.equal(before.ezpos_stage_cloud.sales.n, 1);
    const queue =
      "SELECT count(*)::int n FROM sync_outbox WHERE kind='sale' AND state<>'acknowledged'";
    assert.equal((await query(queue, db, standbyPort))[0].n, 2);
    console.log(
      "CHECKOUT_REPLAY",
      JSON.stringify({ status, earlyPromotionBlocked: true, covered: true }),
    );
    await promote(before, 2, queue, wal);
    return { start, receipt: rows[0] };
  }
  let first;
  async function base() {
    assert.equal(active, source);
    assert.equal(
      (await query("SELECT count(*)::int n FROM sales", "ezpos_stage_lan"))[0]
        .n,
      0,
    );
    if (standbyHome) return streamingBase();
    await query("CHECKPOINT");
    first = (
      await query("SELECT pg_walfile_name(pg_current_wal_insert_lsn()) f")
    )[0].f;
    // Only the PostgreSQL server needs the archive command's environment.
    // Keep its archive key and paths out of subsequently spawned API processes.
    const connection = [
      "PGHOST",
      "PGPORT",
      "PGUSER",
      "PGPASSWORD",
      "PGDATABASE",
    ];
    const saved = { ...process.env };
    try {
      for (const n of connection) process.env[n] = env[n];
      await baseBackup(archive, key, "base-pilot");
    } finally {
      for (const n of connection) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    }
    await mirrorArchive(archive, key, "base-pilot", mirror);
    if (archiveHome)
      await query("SELECT pg_create_restore_point('before_sales')");
  }
  async function restore() {
    assert.equal(active, source);
    const before = await proof();
    assert.ok(before.ezpos_stage_cloud.sales.n >= 1);
    const queue =
      "SELECT count(*)::int n FROM sync_outbox WHERE kind='sale' AND state<>'acknowledged'";
    const pending = (await query(queue, "ezpos_stage_lan"))[0].n;
    assert.equal(pending, 2);
    if (standbyHome) return failover(before, pending, queue);
    const point = (
      await query(
        "SELECT pg_walfile_name(pg_create_restore_point('ezpos_pilot')) f",
      )
    )[0].f;
    // A commit after the marker must be excluded. This also detects starting
    // the original by mistake, or simply playing to the end of available WAL.
    await query("CREATE TABLE after_target_canary(id int)");
    // Reserve the destination name with conflicting bytes in this fresh lab
    // mirror only. An existing object must never be silently overwritten.
    if (archiveHome) {
      const conflict = join(mirror, point + ".ezpg");
      const sentinel = randomBytes(32);
      writeFileSync(conflict, sentinel, { flag: "wx", mode: 0o600 });
      const began = performance.now();
      try {
        await query("SELECT pg_switch_wal()");
        await waitFor("refused archive publication", async () => {
          const [row] = await query(
            "SELECT last_failed_wal,last_archived_wal,failed_count FROM pg_stat_archiver",
          );
          if (!Number(row.failed_count)) return false;
          assert.equal(row.last_failed_wal, point);
          assert.notEqual(row.last_archived_wal, point);
          return true;
        });
        assert.ok(existsSync(join(source, "pg_wal", point)));
        assert.ok(existsSync(join(archive, point + ".ezpg")));
        console.log(
          "ARCHIVE_BLOCKED",
          JSON.stringify({ observedMs: Math.ceil(performance.now() - began) }),
        );
      } finally {
        // Release only our own marker. Preserve any unexpected file.
        assert.deepEqual(readFileSync(conflict), sentinel);
        unlinkSync(conflict);
      }
    } else await query("SELECT pg_switch_wal()");
    assert.ok(first && first.slice(0, 16) === point.slice(0, 16));
    const segments = [];
    for (
      let i = parseInt(first.slice(16), 16);
      i <= parseInt(point.slice(16), 16);
      i++
    ) {
      const f =
        first.slice(0, 16) + i.toString(16).toUpperCase().padStart(8, "0");
      if (!archiveHome) {
        await archiveWal(archive, key, f, join(source, "pg_wal", f));
        await mirrorArchive(archive, key, f, mirror);
      }
      segments.push(f);
    }
    assert.ok(segments.length > 0);
    if (archiveHome) {
      const protectedAt = performance.now();
      await waitFor(
        "PostgreSQL archiver to verify the final mirror",
        async () => {
          const [state] = await query(
            "SELECT last_archived_wal,last_failed_wal,failed_count FROM pg_stat_archiver",
          );
          assert.ok(Number(state.failed_count) >= 1);
          assert.equal(state.last_failed_wal, point);
          return state.last_archived_wal === point;
        },
        90000,
      );
      assert.ok(segments.every((f) => existsSync(join(mirror, f + ".ezpg"))));
      console.log(
        "ARCHIVE_PROTECTED",
        JSON.stringify({
          segments: segments.length,
          waitMs: Math.ceil(performance.now() - protectedAt),
        }),
      );
      // No further copies from the source cluster or its local archive.
      pg("pg_ctl", ["-D", source, "-m", "immediate", "-w", "stop"]);
      active = undefined;
      delete env.EZPOS_ARCHIVE_KEY;
    } else stop();
    // Reject connections even on an accidental restart of the source.
    writeFileSync(
      join(source, "pg_hba.conf"),
      "host all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n",
    );
    const tar = join(recoveryRoot, "base.tar");
    if (archiveHome) {
      // Fault injection uses only new files. Preserve the verified mirror.
      const faults = folder("damaged", recoveryRoot);
      const badTarget = join(faults, "test-output");
      const attempt = () => recoverFile(faults, key, point, badTarget);
      await assert.rejects(attempt(), { code: "ENOENT" });
      assert.ok(!existsSync(badTarget));
      const bytes = readFileSync(join(mirror, point + ".ezpg"));
      bytes[24] ^= 1;
      writeFileSync(join(faults, point + ".ezpg"), bytes, { flag: "wx" });
      await assert.rejects(attempt(), /authenticate|auth tag/i);
      assert.ok(!existsSync(badTarget));
      await assert.rejects(
        recoverFile(mirror, randomBytes(32).toString("hex"), "base-pilot", tar),
        /authenticate|auth tag/i,
      );
      assert.ok(!existsSync(tar));
      console.log("ARCHIVE_REJECTED", [
        "missing WAL",
        "damaged WAL",
        "wrong base key",
      ]);
    }
    await recoverFile(mirror, key, "base-pilot", tar);
    for (const dir of stale ? [stale, target] : [target]) {
      execFileSync("tar", ["-xf", tar, "-C", dir], { windowsHide: true });
    }
    unlinkSync(tar);
    // The base tar can include an incomplete copy of its last segment.
    // Restore complete, authenticated segments on demand from a separate path.
    const stage = folder("segments", recoveryRoot);
    for (const f of segments) await recoverFile(mirror, key, f, join(stage, f));
    async function replay(dir, marker) {
      appendFileSync(
        join(dir, "postgresql.conf"),
        "\narchive_mode=off" +
          restoreFrom(stage) +
          "recovery_target_name='" +
          marker +
          "'\nrecovery_target_action='pause'\n",
      );
      writeFileSync(join(dir, "recovery.signal"), "", { flag: "wx" });
      assert.ok(!existsSync(join(source, "postmaster.pid")));
      start(dir);
      await waitFor(
        "read-only recovery checkpoint",
        async () => {
          const [state] = await query(
            "SELECT pg_is_in_recovery() AS recovering, pg_get_wal_replay_pause_state() AS state",
          );
          assert.ok(state.recovering);
          return state.state === "paused";
        },
        60000,
      );
      const [location] = await query(
        "SELECT current_setting('data_directory') AS path",
      );
      assert.equal(
        location.path.replaceAll("\\", "/").toLowerCase(),
        dir.replaceAll("\\", "/").toLowerCase(),
      );
      await assert.rejects(query("CREATE TABLE must_not_write(id int)"), {
        code: "25006",
      });
      const observed = await proof();
      assert.deepEqual(
        observed,
        before,
        "Recovery evidence mismatch. Keep applications stopped.",
      );
      assert.equal((await query(queue, "ezpos_stage_lan"))[0].n, pending);
      assert.equal(
        (
          await query(
            "SELECT to_regclass('public.after_target_canary') AS canary",
          )
        )[0].canary,
        null,
      );
    }
    if (stale) {
      await assert.rejects(
        replay(stale, "before_sales"),
        /Recovery evidence mismatch/,
      );
      assert.equal(
        (
          await query("SELECT count(*)::int AS n FROM sales", "ezpos_stage_lan")
        )[0].n,
        0,
      );
      assert.ok(
        (await query("SELECT pg_is_in_recovery() AS recovering"))[0].recovering,
      );
      stop();
      console.log("ARCHIVE_STALE_REJECTED", {
        sales: 0,
        expected: before.ezpos_stage_lan.sales.n,
      });
    }
    await replay(target, "ezpos_pilot");
    await query("SELECT pg_wal_replay_resume()");
    // pg_ctl -w can report ready during hot standby, before the last
    // segment has replayed. Never release applications at listener readiness.
    const until = performance.now() + 60000;
    while (
      (await query("SELECT pg_is_in_recovery() AS replaying"))[0].replaying
    ) {
      assert.ok(
        performance.now() < until,
        "Recovery is incomplete. Keep both applications stopped.",
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const [marker] = await query(
      "SELECT pg_is_in_recovery() AS replaying,to_regclass('public.after_target_canary') AS canary,current_setting('data_directory') AS path",
    );
    assert.equal(marker.replaying, false);
    assert.equal(marker.canary, null);
    assert.equal(
      marker.path.replaceAll("\\", "/").toLowerCase(),
      target.replaceAll("\\", "/").toLowerCase(),
    );
    assert.deepEqual(await proof(), before);
    assert.equal((await query(queue, "ezpos_stage_lan"))[0].n, pending);
    console.log(
      "PITR_EVIDENCE",
      JSON.stringify({
        segments: segments.length,
        shop: before.ezpos_stage_lan.sales.n,
        cloud: before.ezpos_stage_cloud.sales.n,
        pending,
        canaryExcluded: true,
      }),
    );
  }
  process.once("exit", stop);
  start(source);
  return {
    url,
    stop,
    base,
    restore,
    crashDuringSale,
    streaming: !!standbyHome,
  };
}

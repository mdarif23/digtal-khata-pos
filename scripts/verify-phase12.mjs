// Read-only verification of the Phase 12 lab captures. Report only known
// numeric measurements, fixed labels and file digests, never raw log text.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function count(rows, pattern) {
  return rows.filter((row) => pattern.test(row)).length;
}

function single(rows, pattern) {
  const matches = rows.filter((row) => pattern.test(row));
  check(matches.length === 1, "missing or repeated " + pattern.source);
  return matches[0];
}

function number(value, field, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(value) && value > 0 && value <= max, "invalid or excessive " + field);
  return value;
}

function fields(record, expected) {
  for (const [field, value] of Object.entries(expected)) {
    check(record?.[field] === value, "unexpected " + field);
  }
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("invalid event JSON");
  }
}

function event(rows, name) {
  return parse(single(rows, new RegExp("^" + name + "\\b")).slice(name.length));
}

export function nodeSuite(rows, minimum) {
  const metric = (name) =>
    Number(
      single(rows, new RegExp("^ℹ " + name + " \\d+$"))
        .split(" ")
        .at(-1),
    );
  const tests = metric("tests");
  check(tests >= minimum && tests === metric("pass"), "incomplete test suite");
  check(
    count(rows, /^✔ /) === tests + metric("suites") && /^ℹ duration_ms [\d.]+$/.test(rows.at(-1)),
    "individual results do not match the final summary",
  );
  for (const name of ["fail", "skipped", "cancelled", "todo"]) {
    check(metric(name) === 0, "nonzero " + name);
  }
  return tests;
}

export function browser(rows, specs) {
  const total = Object.values(specs).reduce((a, b) => a + b, 0);
  const summary = single(rows, /^\d+ passed \(/);
  check(summary.startsWith(total + " passed ") && summary === rows.at(-1), "wrong browser summary");
  check(!count(rows, /^\d+ (failed|skipped|flaky|interrupted|did not run)\b/), "incomplete browser run");
  check(count(rows, /^ok\s+\d+ /) === total, "unexpected browser case count");
  for (const [name, size] of Object.entries(specs)) {
    const cases = rows.filter((row) => /^ok\s+\d+ /.test(row) && row.includes(name + ".spec.ts:"));
    // Parameterized Playwright cases can share their source line.
    const names = cases.map((row) => row.replace(/^ok\s+\d+ /, "").replace(/ \([\d.]+m?s\)$/, ""));
    check(cases.length === size && new Set(names).size === size, "missing or duplicate " + name + " cases");
  }
  return { passed: total };
}

function timing({ shopMs, cloudMs }) {
  return { shopMs: number(shopMs, "shopMs", 30 * 60000), cloudMs: number(cloudMs, "cloudMs", 60 * 60000) };
}

function lsn(value) {
  check(typeof value === "string" && /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/.test(value), "invalid WAL position");
  const [high, low] = value.split("/");
  return (BigInt("0x" + high) << 32n) + BigInt("0x" + low);
}

// Match every recovery marker in order. An extra promotion or reopening
// in the blocked case must fail even when the Node summary says "pass".
function sequence(rows, names) {
  const markers = rows.filter((row) => /^(STANDBY_|CHECKOUT_|ARCHIVE_|PITR_|LINK_)/.test(row));
  check(markers.map((row) => row.split(" ")[0]).join(" ") === names, "unexpected recovery event sequence");
  return markers.map((row) => row.slice(row.indexOf(" ") + 1));
}

export function checkout(rows, mode) {
  const missing = mode !== "received";
  const reopen = mode !== "hold";
  const names = ["STANDBY_READY", "STANDBY_WAL"];
  if (missing) names.push("CHECKOUT_HELD");
  if (mode === "salvage") names.push("CHECKOUT_LOG_STAGED");
  if (reopen) names.push("STANDBY_WAL", "CHECKOUT_REPLAY", "STANDBY_EVIDENCE", "CHECKOUT_REOPEN");
  const data = sequence(rows, names.join(" "));
  check(
    data.shift() === "{ commitWaitObserved: true, mode: 'remote_apply' }",
    "missing synchronous commit probe",
  );
  const first = parse(data.shift());
  const commit = lsn(first.lastCommit);
  fields(first, { standby: true, covered: false });
  check(
    lsn(first.flushed) >= commit &&
      lsn(first.replayed) <= lsn(first.received) &&
      lsn(first.replayed) < commit &&
      lsn(first.received) < commit === missing,
    "unexpected initial WAL coverage",
  );
  if (missing)
    fields(parse(data.shift()), {
      status: null,
      missingCommit: true,
      readOnly: true,
      shop: 2,
      cloud: 1,
      pending: 1,
      unresolved: 1,
    });
  if (!reopen) return { outcome: "held", unresolved: 1 };
  if (mode === "salvage") {
    const staged = parse(data.shift());
    fields(staged, { sourceStopped: true });
    number(staged.segments, "staged segments", 2);
  }
  const last = parse(data.shift());
  fields(last, { standby: true, covered: true, lastCommit: first.lastCommit, flushed: first.flushed });
  if (mode === "salvage") check(last.received === null, "unexpected streaming receiver");
  else check(lsn(last.received) >= commit, "missing received commit");
  check(lsn(last.replayed) >= commit, "replay short of commit");
  fields(parse(data.shift()), { status: null, earlyPromotionBlocked: true, covered: true });
  fields(parse(data.shift()), {
    wal: first.lastCommit,
    covered: true,
    shop: 3,
    cloud: 1,
    pending: 2,
    immediateStop: true,
  });
  const result = parse(data.shift());
  fields(result, { retries: 2, confirmed: 3, units: 3 });
  return { outcome: "reopened", ...timing(result) };
}

function archive(rows) {
  const [blocked, protectedLog, rejected, stale, evidence, reopened] = sequence(
    rows,
    "ARCHIVE_BLOCKED ARCHIVE_PROTECTED ARCHIVE_REJECTED ARCHIVE_STALE_REJECTED PITR_EVIDENCE PITR_REOPEN",
  );
  number(parse(blocked).observedMs, "archive fault detection");
  const { segments, waitMs } = parse(protectedLog);
  number(segments, "archive segments");
  number(waitMs, "mirror wait");
  check(
    rejected === "[ 'missing WAL', 'damaged WAL', 'wrong base key' ]" &&
      stale === "{ sales: 0, expected: 3 }",
    "missing archive rejection checks",
  );
  fields(parse(evidence), { segments, shop: 3, cloud: 1, pending: 2, canaryExcluded: true });
  return timing(parse(reopened));
}

function replacement(record) {
  return {
    reconciliationMs: number(record.reconciliationMs, "reconciliationMs"),
    replacementMs: number(record.replacementMs, "replacementMs", 60 * 60000),
  };
}

const suite = (minimum, inspect) => (rows) => ({ passed: nodeSuite(rows, minimum), ...inspect?.(rows) });
const checks = {
  close12hold: suite(8, (rows) => checkout(rows, "hold")),
  gapcontrol12: suite(8, (rows) => checkout(rows, "received")),
  close12salvage: suite(8, (rows) => checkout(rows, "salvage")),
  close12archive: suite(9, archive),
  link12b: suite(8, (rows) => {
    const [pending, recovered] = sequence(rows, "LINK_PENDING LINK_RECOVERED").map(parse);
    fields(pending, { pending: 2, cloud: 1 });
    fields(recovered, { confirmed: 3, pending: 0, units: 3 });
    return { drainMs: number(recovered.drainMs, "drainMs") };
  }),
  close12offline: suite(50, (rows) => {
    single(rows, /^✔ replays 1000 customer events /);
  }),
  close12phone: suite(15, (rows) => {
    const result = event(rows, "ANDROID_REPLACEMENT");
    fields(result, { unitsRemaining: 19, unitsHeld: 10 });
    return replacement(result);
  }),
  till12: (rows) => {
    const result = event(rows, "WINDOWS_REPLACEMENT");
    fields(result, { checkouts: 20 });
    return { ...browser(rows, { "windows-pilot": 1 }), ...replacement(result) };
  },
  scan12e: (rows) => {
    const result = event(rows, "SCANNER_DRILL");
    fields(result, { scans: 20 });
    return { ...browser(rows, { "core-pos-load": 1 }), p95Ms: number(result.p95Ms, "scanner p95") };
  },
  closure12bridge: (rows) => {
    const cases = rows.filter((row) => row.startsWith("✔ bridge recovery "));
    const modes = ["before", "after", "interrupted", "refused", "reconnected"];
    check(
      rows.at(-1) === "E2E chain: ALL GREEN" &&
        cases.length === modes.length &&
        modes.every((mode) =>
          cases.includes(
            "✔ bridge recovery " + mode + ": original command retained and no repeat dispatch",
          ),
        ),
      "incomplete bridge fault checks",
    );
    return { faultCases: modes.length };
  },
  close12desk: suite(7, (rows) => {
    single(rows, /^✔ an isolated WAL backup /);
  }),
  close12mobile: suite(44, (rows) => {
    single(rows, /^✔ a WAL snapshot retains pending cash /);
  }),
  close12bridgeunit: suite(31, (rows) => {
    single(rows, /^✔ restart after dispatch/);
  }),
  close12server: suite(20, (rows) => {
    single(rows, /^✔ an archived WAL name is immutable /);
  }),
  close12web: (rows) => browser(rows, { "pos-checkout": 8, "queue-recovery": 2 }),
  close12posunit: (rows) => {
    single(rows, /^✓ .*ManagerRecovery\.test\.tsx /);
    const files = new Map();
    for (const row of rows) {
      const match = row.match(/^✓ (.+\.test\.[jt]sx?) \((\d+) tests?\)/);
      if (!match) continue;
      check(!files.has(match[1]), "duplicate web unit file");
      files.set(match[1], Number(match[2]));
    }
    const passed = [...files.values()].reduce((sum, n) => sum + n, 0);
    check(passed >= 672, "incomplete web unit suite");
    single(rows, new RegExp("^Test Files\\s+" + files.size + " passed \\(" + files.size + "\\)$"));
    single(rows, new RegExp("^Tests\\s+" + passed + " passed \\(" + passed + "\\)$"));
    return { passed };
  },
};
for (const size of [201, 1000, 10000]) {
  checks["queue12-" + size] = suite(14, (rows) => {
    const result = event(rows, "QUEUE_DRILL");
    fields(result, { size });
    return {
      events: size,
      drainMs: number(result.drainMs, "drainMs"),
      checkouts: number(result.checkouts, "checkouts"),
    };
  });
}
for (const name of ["cold", "coldboot"]) {
  checks[name] = (rows) => {
    const result = event(rows, "ANDROID_OFFLINE_COLD_LAUNCH");
    fields(result, { cashBlocked: true, unchangedKeys: 2 });
    check((result.reboot ?? false) === (name === "coldboot"), "wrong reboot mode");
    return { elapsedMs: number(result.elapsedMs, "cold launch") };
  };
}

export function verify(lab, android = lab) {
  const files = {};
  for (const [name, inspect] of Object.entries(checks)) {
    const file = name + ".log";
    let bytes;
    try {
      bytes = readFileSync(join(name === "cold" || name === "coldboot" ? android : lab, file));
    } catch {
      throw new Error(file + " missing or unreadable");
    }
    const rows = stripVTControlCharacters(bytes.toString("utf8"))
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^ℹ (?=[A-Z_]+ )/, ""))
      .filter(Boolean);
    try {
      files[file] = { ...inspect(rows), sha256: createHash("sha256").update(bytes).digest("hex") };
    } catch (error) {
      throw new Error(file + " " + error.message);
    }
  }
  return { scope: "Phase 12 isolated lab", files };
}

export function compareBaseline(report, baseline) {
  for (const [name, result] of Object.entries(report.files)) {
    check(isDeepStrictEqual(result, baseline.files?.[name]), name + " differs from the saved evidence");
  }
  check(isDeepStrictEqual(report, baseline), "unexpected evidence scope or file list");
}

if (import.meta.main) {
  try {
    const compare = process.argv[2] === "--check";
    const args = process.argv.slice(compare ? 3 : 2);
    check(
      (args.length === 1 || args.length === 2) && args.every((arg) => !arg.startsWith("--")),
      "Usage: node scripts/verify-phase12.mjs [--check] LAB_DIR [ANDROID_DIR]",
    );
    const report = verify(...args);
    if (compare) {
      const file = new URL("../docs/multi-terminal/phase-12-lab-evidence.json", import.meta.url);
      compareBaseline(report, parse(readFileSync(file, "utf8")));
      console.log(Object.keys(report.files).length + " lab captures match the saved Phase 12 evidence.");
    } else {
      console.log(JSON.stringify(report, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

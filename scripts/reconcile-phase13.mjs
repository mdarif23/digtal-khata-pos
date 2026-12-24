// Read-only, fixture-specific reconciliation. Never copy untrusted log text into the report.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";

function check(ok, message) {
  if (!ok) throw Error(message);
}

const fixtures = {
  windows: { start: 10, recovery: [1, 2], name: "Windows" },
  phone: { start: 3, recovery: [1], name: "Android simulation" },
  lan: { start: 13, recovery: [1, 2, 3], name: "LAN pair" },
  mixed: { start: 3, recovery: [2], name: "Web and storefront" },
};

function readRows(log, groups, tests) {
  const lines = stripVTControlCharacters(log)
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (groups[0] === "windows") {
    const summary = lines.filter((line) =>
      /^\d+ (passed|failed|skipped|flaky|interrupted|did not run)\b/.test(line),
    );
    check(
      summary.length === 1 &&
        summary[0].startsWith(tests + " passed ") &&
        lines.filter((l) => /^ok\s+\d+ /.test(l)).length === tests,
      "Incomplete Windows and web run",
    );
  } else {
    for (const [name, value] of Object.entries({
      tests,
      pass: tests,
      fail: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
    })) {
      const summary = lines.filter((l) => l.startsWith("ℹ " + name + " "));
      check(
        summary.length === 1 && summary[0] === "ℹ " + name + " " + value,
        "Invalid test summary for " + groups[0],
      );
    }
  }
  return lines
    .filter((l) => l.includes("RECONCILED_CLOSE"))
    .map((l) => {
      let row;
      try {
        row = JSON.parse(l.match(/^RECONCILED_CLOSE (\{.*\})$/)?.[1]);
      } catch {
        throw Error("Malformed close record");
      }
      check(groups.includes(row.group), "Unexpected cohort");
      return row;
    });
}

export function report(run, read, { current = false } = {}) {
  check(/^lab-\d{8}-\d{4}$/.test(run), "Expected a lab-YYYYMMDD-HHMM run ID");
  const sources = [],
    rows = [];
  // Historical handover checks must still require their original captures.
  // Current runs add two browser cases and the three-register stock race.
  for (const [name, groups, tests] of [
    ["close133windows.log", ["windows"], current ? 13 : 11],
    ["close133pilot.log", ["phone", "mixed"], current ? 3 : 2],
    ["close133lan.log", ["lan"], 4],
  ]) {
    const bytes = read(name);
    rows.push(...readRows(bytes.toString("utf8"), groups, tests));
    sources.push(
      "| " + name + " | " + tests + " | `" + createHash("sha256").update(bytes).digest("hex") + "` |",
    );
  }

  const money = [],
    inventory = [];
  for (const [group, { start, recovery, name }] of Object.entries(fixtures)) {
    const closes = rows.filter((r) => r.group === group);
    check(closes.length === 3, name + " needs three closes");
    let last = {};
    for (const [index, row] of closes.entries()) {
      const close = index + 1;
      const label = name + " close " + close;
      const mixed = group === "mixed";
      const drawers = close * (group === "lan" ? 2 : 1);
      const sales = mixed ? [3, 3, 4][index] : drawers;
      const refunds = mixed && close >= 2 ? 100 : 0;
      const due = mixed ? 100 : 0;
      const paid = sales * 100 - due;
      const returned = refunds / 100;
      const expected = {
        run,
        group,
        close,
        drawers,
        sales,
        gross: sales * 100,
        paid,
        refunds,
        cash: paid - refunds,
        due,
        confirmed: Number(mixed),
        released: Number(mixed),
        reserved: 0,
        sold: sales,
        returned,
        stock: start - sales + returned,
        ...(group === "lan" ? { shopBudget: start - sales } : {}),
        pending: 0,
        oldestMs: null,
      };
      const { recoveryMs, ...observed } = row;
      check(
        recovery.includes(close) ? Number.isSafeInteger(recoveryMs) && recoveryMs > 0 : recoveryMs === null,
        label + " recovery evidence",
      );
      for (const [key, value] of Object.entries(expected))
        check(observed[key] === value, label + " mismatch in " + key);
      check(isDeepStrictEqual(observed, expected), label + " unexpected fields");
      const change = (k) => row[k] - (last[k] ?? 0);
      const line = (...values) => "| " + [name, close, ...values].join(" | ") + " |";
      money.push(
        line(
          ...["drawers", "sales", "gross", "paid", "refunds", "cash"].map(change),
          row.due,
          row.pending,
          "—",
          recoveryMs ?? "—",
        ),
      );
      inventory.push(
        line(
          ...["confirmed", "released", "sold", "returned"].map(change),
          row.reserved,
          row.shopBudget ?? "—",
          row.stock,
        ),
      );
      last = row;
    }
  }
  return [
    "# Phase 13.3 daily reconciliation · " + run,
    "",
    "**Isolated lab only. Production rollout remains on hold.** Each group completed three simulated closes. Physical and merchant validation remain deferred.",
    "",
    "## Money and recovery",
    "",
    "Amounts are BDT. Each row shows activity since the preceding close in that group. Cash excludes opening floats and includes cash refunds as outflows. Due and pending work are closing balances. An empty queue has no oldest age. Recovery is the measured exercise interval in milliseconds. A dash means no applicable measurement.",
    "",
    "| Group | Close | Drawers | Sales | Gross | Paid | Refunds | Net cash | Due | Pending | Oldest ms | Recovery ms |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...money,
    "",
    "## Stock and online reservations",
    "",
    "Confirmed, released, sold and returned units show activity during each interval. The last three columns are closing balances. The cloud reserves the LAN budget for shop use. Those units are included in on-hand stock and excluded from online holds.",
    "",
    "| Group | Close | Confirmed | Released | Sold | Returned | Online holds | LAN budget | On hand |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...inventory,
    "",
    "Opening units were 10 for Windows, 3 for Android, 13 for the LAN pair and 3 for the mixed branch. The mixed branch retained one unpaid BDT 100 delivery order. The second drawer opening in that branch supplied BDT 100 for the refund.",
    "",
    "## Local evidence",
    "",
    "| Capture | Passed | SHA-256 |",
    "|---|---:|---|",
    ...sources,
    "",
    "See the [pilot record](phase-13-pilot.md#phase-133-reconciliation) for outage definitions and scope.",
    "",
  ].join("\n");
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const compare = args[0] === "--check";
    const current = args[0] === "--current";
    if (compare || current) args.shift();
    check(args.length === 2, "Usage: node scripts/reconcile-phase13.mjs [--check|--current] LAB_DIR RUN_ID");
    const result = report(args[1], (name) => readFileSync(join(args[0], name)), { current });
    if (compare) {
      const file = new URL("../docs/multi-terminal/phase-13-3-reconciliation.md", import.meta.url);
      check(
        readFileSync(file, "utf8").replaceAll("\r\n", "\n") === result,
        "Report or log digests changed",
      );
      console.log("All 12 close records and three captures match the saved lab report.");
    } else process.stdout.write(result);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

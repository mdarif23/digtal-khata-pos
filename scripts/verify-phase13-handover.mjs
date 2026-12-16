// Read-only checks for this specific lab rehearsal. No application switches or network calls.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { report } from "./reconcile-phase13.mjs";

const evidence = new URL("../docs/multi-terminal/phase-13-4-evidence.json", import.meta.url);
const prior = new URL("../docs/multi-terminal/phase-13-3-reconciliation.md", import.meta.url);
function requireMatch(ok, label) {
  if (!ok) throw Error("Hold for review — " + label);
}

export function verifyHandover(read) {
  const digests = {};
  function capture(name) {
    const bytes = read(name);
    digests[name] = createHash("sha256").update(bytes).digest("hex");
    return stripVTControlCharacters(bytes.toString("utf8"))
      .split(/\r?\n/)
      .map((l) => l.trim());
  }
  function event(lines, label) {
    const matches = lines.filter((l) => l.includes(label));
    requireMatch(matches.length === 1 && matches[0].startsWith(label + " "), label);
    try {
      return JSON.parse(matches[0].slice(label.length + 1));
    } catch {
      throw Error("Invalid " + label + " record");
    }
  }
  function summary(lines, pattern, expected) {
    const entries = lines.filter((l) => pattern.test(l));
    requireMatch(entries.length === 1 && entries[0] === expected, expected);
  }
  function browser(name, desktop) {
    const lines = capture(name);
    const count = desktop ? 11 : 10;
    const totals = lines.filter((l) =>
      /^\d+ (passed|failed|skipped|flaky|interrupted|did not run)\b/.test(l),
    );
    requireMatch(totals.length === 1 && totals[0].startsWith(count + " passed "), name);
    const cases = lines
      .filter((l) => /^ok\s+\d+ /.test(l))
      .map((l) =>
        l
          .replace(/^ok\s+\d+ /, "")
          .replace(/ \([^()]+\)$/, "")
          .replaceAll("\\", "/"),
      );
    const web = cases.filter((l) => /^e2e\/(pos-checkout|queue-recovery)\.spec\.ts:/.test(l));
    requireMatch(
      cases.length === count &&
        new Set(web).size === 10 &&
        web.length === 10 &&
        web.filter((l) => l.startsWith("e2e/queue-recovery.spec.ts:")).length === 2 &&
        cases.filter((l) => l.startsWith("e2e/windows-upgrade.spec.ts:")).length === Number(desktop),
      name + " web cases",
    );
    return { web, lines };
  }
  const { web, lines } = browser("handover134windows.log", true);
  const off = browser("handover134off.log", false);
  requireMatch(
    isDeepStrictEqual(web, off.web) && !off.lines.some((l) => /WINDOWS_UPGRADE|PILOT_CLOSE/.test(l)),
    "browser coverage",
  );
  const windows = event(lines, "WINDOWS_UPGRADE");
  requireMatch(
    isDeepStrictEqual(windows, {
      previous: "4f350dc0e2a72abd311d941149c5f1990e3c9933664765d18d385724c3f299d4",
      candidate: "d8518356cf50dbc9d2ae2b80c69d7bd2f8d03b722669d7f0a86f04bbb93d2377",
      fresh: true,
      versions: ["0.9.0", "0.9.1-alpha.1"],
      journal: 1,
      closes: 3,
    }),
    "unqualified Windows build or journal",
  );
  const steps = lines.filter((l) => l.includes("PILOT_CLOSE"));
  requireMatch(steps.length === 3, "Windows close count");
  for (const [i, step] of ["rollback", "upgrade", "restored"].entries()) {
    const closes = i + 1;
    requireMatch(
      isDeepStrictEqual(event([steps[i]], "PILOT_CLOSE"), {
        step,
        closes,
        cash: 100 * closes,
        remaining: 10 - closes,
        pending: 0,
      }),
      "Windows " + step,
    );
  }
  const groups = capture("handover134groups.log");
  for (const [name, count] of Object.entries({
    tests: 1,
    pass: 1,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  }))
    summary(groups, new RegExp("^ℹ " + name + " "), "ℹ " + name + " " + count);
  const support = event(groups, "LAB_HANDOVER");
  requireMatch(
    isDeepStrictEqual(support, {
      active: 0,
      confirmed: 2,
      released: 1,
      pending: 0,
      balanced: 4,
      sales: 3,
      paid: 300,
      hardware: 0,
      actions: ["recovery.escalate", "recovery.verify"],
    }),
    "group reconciliation or audit trail",
  );
  const units = capture("handover134units.log");
  summary(units, /^Test Files\s/, "Test Files  132 passed (132)");
  summary(units, /^Tests\s/, "Tests  672 passed (672)");
  return {
    scope: "isolated lab",
    production: "hold",
    legacyReader: "retain",
    windows,
    support,
    web: { unitTests: 672, browserCasesPerMode: web.length },
    digests,
  };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const check = args[0] === "--check";
    if (check) args.shift();
    requireMatch(args.length === 1, "Usage: node scripts/verify-phase13-handover.mjs [--check] LAB_DIR");
    const read = (name) => readFileSync(join(args[0], name));
    const previous = report("lab-20261216-1305", read);
    requireMatch(
      previous === readFileSync(prior, "utf8").replaceAll("\r\n", "\n"),
      "previous reconciliation changed",
    );
    const result = verifyHandover(read);
    if (check) {
      requireMatch(
        isDeepStrictEqual(result, JSON.parse(readFileSync(evidence, "utf8"))),
        "evidence changed",
      );
      console.log("The 12 prior closes and four handover captures match. Production remains on hold.");
    } else console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e.code ? "Cannot read a required lab capture or record." : e.message);
    process.exitCode = 1;
  }
}

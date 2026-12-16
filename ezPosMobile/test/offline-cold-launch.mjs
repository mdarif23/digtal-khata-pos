// Run against the separate lab package on a disposable emulator.
// Reserve one more basket than EZPOS_QA_PENDING (default 1), disconnect,
// pay all but one and display every active basket on the same screen.
// EZPOS_QA_REBOOT=1 also reboots the entire disposable emulator.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const serial = process.env.EZPOS_QA_EMULATOR;
assert.match(serial ?? "", /^emulator-\d+$/);
const pkg = "com.ezpos.mobile.pilot.lab";
const reboot = process.env.EZPOS_QA_REBOOT === "1";
const pending = Number(process.env.EZPOS_QA_PENDING ?? 1);
assert.ok([1, 2].includes(pending), "Use one or two pending lab payments");
const adb = join(
  process.env.ANDROID_HOME,
  "platform-tools",
  process.platform === "win32" ? "adb.exe" : "adb",
);
const shell = (...args) =>
  execFileSync(adb, ["-s", serial, "shell", ...args], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
assert.equal(shell("getprop", "ro.kernel.qemu"), "1");
assert.match(shell("pm", "path", pkg), /^package:/);
function assertOffline() {
  assert.equal(
    shell("settings", "get", "global", "airplane_mode_on"),
    "1",
    "Enable airplane mode in the disposable emulator first",
  );
  const routes = shell("ip", "route", "show", "table", "all");
  assert.match(routes, /\bdev lo\b/, "Could not inspect emulator routes");
  assert.ok(
    !routes
      .split("\n")
      .some(
        (route) => /^default\s/.test(route) && !/\bdev dummy0\b/.test(route),
      ),
    "The emulator still has a default network route",
  );
}

function readScreen() {
  const snapshotPath = "/data/local/tmp/ezpos-offline-" + process.pid + ".xml";
  try {
    assert.ok(
      shell("uiautomator", "dump", snapshotPath).includes(snapshotPath),
    );
    return screenLabels(shell("cat", snapshotPath));
  } finally {
    shell("rm", "-f", snapshotPath);
  }
}

function screenLabels(xml) {
  const labels = [...xml.matchAll(/<node\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((node) => node.includes('package="' + pkg + '"'))
    .flatMap((node) =>
      [...node.matchAll(/(?:text|content-desc)="([^"]+)"/g)].map((m) => m[1]),
    );
  return labels.join("\n");
}
function snapshot(screen) {
  const total = screen.match(/Unused 1 · Pending \d+ · BDT [\d,.]+/)?.[0];
  assert.ok(
    total?.includes(`Pending ${pending} ·`) &&
      Number(total.split("BDT ")[1].replaceAll(",", "")) > 0,
    "Show one unused basket and the requested pending payments",
  );
  // Ignore confirmed receipts from previous shifts. Compare by payment state,
  // since the app orders records by payment time after a sale.
  const lines = screen.split("\n");
  function keysFor(state, count) {
    const ids = lines.flatMap((line, index) => line === state ? [lines[index + 1]] : []);
    assert.equal(ids.length, count, "Unexpected basket count for " + state);
    for (const key of ids)
      assert.match(key ?? "", /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    return ids.sort();
  }
  const keys = [
    ...keysFor("Cash saved · upload pending", pending),
    ...keysFor("Reserved · unused", 1),
  ];
  assert.equal(new Set(keys).size, keys.length, "Repeated operation ID");
  return { total, keys };
}

assertOffline();
const before = readScreen();
const original = snapshot(before);
assert.ok(
  before.includes("Take cash"),
  "The unused reservation should be valid before the restart",
);
const readBoot = () => shell("cat", "/proc/sys/kernel/random/boot_id");
const oldBoot = readBoot();
const start = performance.now();
shell("am", "force-stop", pkg);
assert.equal(shell("ps", "-A", "-o", "NAME").split(/\s+/).includes(pkg), false);
if (reboot) {
  execFileSync(adb, ["-s", serial, "reboot"], {
    windowsHide: true,
    timeout: 15000,
  });
  let ready = false;
  while (performance.now() - start < 120000) {
    await sleep(1000);
    try {
      if (
        shell("getprop", "sys.boot_completed") === "1" &&
        readBoot() !== oldBoot
      ) {
        ready = true;
        break;
      }
    } catch {
      // adb disconnects during a reboot.
    }
  }
  assert.ok(ready, "Guest failed to reboot");
  assert.equal(shell("getprop", "ro.kernel.qemu"), "1");
  assertOffline();
}
const launch = performance.now();
shell("am", "start", "-W", "-n", pkg + "/.MainActivity");
let restored = "";
while (performance.now() - launch < 45000) {
  try {
    restored = readScreen();
  } catch {
    await sleep(250);
    continue;
  }
  if (
    restored.includes("Cash saved · upload pending") &&
    restored.includes("Reserved · unused")
  )
    break;
  await sleep(250);
}
const elapsedMs = Math.ceil(performance.now() - start);
assertOffline();
assert.deepEqual(snapshot(restored), original);
assert.ok(
  restored.includes("Expired or unverified. Reconnect before taking cash."),
);
assert.ok(!restored.includes("Take cash"));
console.log(
  "ANDROID_OFFLINE_COLD_LAUNCH",
  JSON.stringify({
    reboot,
    elapsedMs,
    unchangedKeys: original.keys.length,
    summary: original.total,
    cashBlocked: true,
  }),
);

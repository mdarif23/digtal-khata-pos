// Explicitly target only a disposable, running Android emulator with Expo Go.
// Called only by deviceSessions.integration.test.ts with synthetic data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export async function runRecoveryEmulator({
  ticket,
  request,
  payment,
  accepted,
  call,
}) {
  assert.equal(process.env.INTEGRATION_TESTS, "1");
  const device = process.env.EZPOS_QA_EMULATOR,
    bundle = process.env.EZPOS_QA_BUNDLE;
  assert.match(device, /^emulator-\d+$/);
  const id = randomBytes(8).toString("hex"),
    host = "10.0.2.2:15482",
    js = readFileSync(bundle);
  const adb = join(
    process.env.ANDROID_HOME,
    "platform-tools",
    process.platform === "win32" ? "adb.exe" : "adb",
  );
  const shell = (...args) =>
    execFileSync(adb, ["-s", device, "shell", ...args], {
      windowsHide: true,
      timeout: 15000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  assert.equal(shell("getprop", "ro.kernel.qemu"), "1");
  assert.match(shell("pm", "path", "host.exp.exponent"), /^package:/);
  const reboot = process.env.EZPOS_QA_REBOOT === "1";
  const readBootId = () => shell("cat", "/proc/sys/kernel/random/boot_id");
  async function restartGuest() {
    const old = readBootId();
    assert.match(old, /^[0-9a-f-]{36}$/);
    assert.ok(shell("pidof", "host.exp.exponent"));
    const start = performance.now();
    shell("am", "force-stop", "host.exp.exponent");
    execFileSync(adb, ["-s", device, "reboot"], {
      windowsHide: true,
      timeout: 15000,
    });
    while (performance.now() - start < 120000) {
      await sleep(1000);
      let id;
      try {
        if (shell("getprop", "sys.boot_completed") !== "1") continue;
        id = readBootId();
      } catch {
        continue;
      } // adb disconnects during the guest restart
      if (id === old) continue;
      assert.match(id, /^[0-9a-f-]{36}$/);
      assert.equal(shell("getprop", "ro.kernel.qemu"), "1");
      console.log(
        "ANDROID_GUEST_RESTART",
        JSON.stringify({ bootMs: Math.ceil(performance.now() - start) }),
      );
      return start;
    }
    throw Error("No fresh Android emulator boot");
  }
  let stage, outcome, requested, stoppedAt;
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    requested = true;
    if (req.url === "/step")
      return res.end(
        JSON.stringify({ id, stage, ticket, request, payment, reboot }),
      );
    if (
      stage === "recover" &&
      req.method === "POST" &&
      (req.url === "/upload" || req.url === "/resolve")
    ) {
      const upload = req.url === "/upload";
      let body = "";
      req.on("data", (chunk) => {
        if (body.length < 2048) body += chunk;
      });
      req.on("end", async () => {
        try {
          // The emulator never receives a device credential. Relay only the
          // two exact operations for the current synthetic fixture.
          const expected = upload
            ? payment
            : { key: payment.key, saleId: accepted.saleId };
          assert.deepEqual(JSON.parse(body), expected);
          const response = await call(upload ? "upload" : "resolve", expected);
          assert.equal(response.status, 200);
          if (upload) assert.equal(response.data.invoice, accepted.invoice);
          else assert.equal(response.data.state, "confirmed");
          res.end(JSON.stringify(response.data));
        } catch {
          res.writeHead(409);
          res.end();
        }
      });
      return;
    }
    if (req.url === "/result" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk) => {
        if (raw.length < 2048) raw += chunk;
      });
      req.on("end", () => {
        res.end("ok");
        outcome = raw;
      });
      return;
    }
    if (req.url === "/main.bundle") {
      res.setHeader("Content-Type", "application/javascript");
      return res.end(js);
    }
    if (req.url !== "/" && !req.url.startsWith("/?")) {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader("Content-Type", "application/expo+json");
    res.setHeader("expo-protocol-version", "0");
    res.end(
      JSON.stringify({
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        runtimeVersion: "exposdk:55.0.0",
        launchAsset: {
          key: id + stage,
          contentType: "application/javascript",
          url: "http://" + host + "/main.bundle",
        },
        assets: [],
        metadata: {},
        extra: {
          expoClient: {
            name: "SQLite QA",
            slug: "ezpos-recovery",
            sdkVersion: "55.0.0",
            hostUri: host,
            platforms: ["android"],
          },
          expoGo: {
            debuggerHost: host,
            mainModuleName: "index",
            packagerOpts: { dev: false },
          },
          scopeKey: "@anonymous/ezpos-recovery",
        },
      }),
    );
  });
  await new Promise((ok, fail) =>
    server.once("error", fail).listen(15482, "127.0.0.1", ok),
  );
  try {
    for (stage of ["prepare", "recover"]) {
      outcome = undefined;
      shell("am", "force-stop", "host.exp.exponent");
      await sleep(1000);
      requested = false;
      const start = performance.now();
      const launch = () =>
        shell(
          "am",
          "start",
          "-W",
          "-a",
          "android.intent.action.VIEW",
          "-d",
          "exp://" + host,
          "host.exp.exponent",
        );
      launch();
      // Expo Go can complete its launcher activity without opening the URL.
      // Reopen only if the lab server received no request. Never repeat a sale.
      while (!requested && performance.now() - start < 8000) await sleep(150);
      if (!requested) launch();
      while (!outcome && performance.now() - start < 45000) await sleep(150);
      assert.ok(outcome, "No Expo Go result for " + stage);
      const result = JSON.parse(outcome);
      assert.equal(result.stage, stage, result.failure);
      if (reboot && stage === "prepare")
        assert.equal(result.openTransaction, true);
      if (stage === "recover") {
        if (reboot) {
          assert.ok(stoppedAt);
          result.interruptionMs = Math.ceil(performance.now() - stoppedAt);
        }
        assert.equal(result.verifiedSale, accepted.saleId);
        delete result.verifiedSale;
      }
      const launchToResultMs = Math.ceil(performance.now() - start);
      const memory = shell("dumpsys", "meminfo", "host.exp.exponent").match(
        /TOTAL PSS:\s*(\d+)/,
      );
      console.log(
        JSON.stringify({
          ...result,
          launchToResultMs,
          pssKiB: Number(memory?.[1]),
        }),
      );
      if (reboot && stage === "prepare") stoppedAt = await restartGuest();
    }
  } finally {
    server.close();
    server.closeAllConnections();
    shell("am", "force-stop", "host.exp.exponent");
  }
}

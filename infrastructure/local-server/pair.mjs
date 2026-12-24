#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";
import { backendDir, cloudOrigin, envPath, option } from "./common.mjs";

async function pair() {
  const original = readFileSync(envPath, "utf8");
  const env = parseEnv(original);
  if (env.EZPOS_RUNTIME === "store") {
    const result = spawnSync(process.execPath, ["dist/src/store/enroll.js"], {
      cwd: backendDir, stdio: "inherit", windowsHide: true, env:{...process.env,DOTENV_CONFIG_PATH:envPath},
    });
    return result.status === 0;
  }
  const id = Number(option("--terminal-id"));
  const secret = process.env.EZPOS_PAIR_SECRET || option("--secret");
  if (!Number.isSafeInteger(id) || id < 1 || !/^ezpos_tb_[A-Za-z0-9_-]+$/.test(secret)) {
    throw new Error("Invalid credentials.");
  }
  if (!env.EZPOS_SYNC_TERMINAL_ID && process.env.EZPOS_ALLOW_NEW_LAN_PAIRING !== "true") {
    console.error("New LAN enrollment is paused.");
    return false;
  }
  const origin = cloudOrigin(env.EZPOS_SYNC_CLOUD_URL);
  if (env.NODE_ENV === "production" && !origin.startsWith("https:")) return false;
  const response = await fetch(origin + "/api/sync/bootstrap/v2", {
    headers: { Authorization: "Bearer " + secret, "X-Terminal-Id": String(id) },
    signal: AbortSignal.timeout(15000), redirect: "error",
  });
  if (!response.ok) return false;
  const { data } = await response.json();
  const business = data?.business?.id;
  const location = data?.terminal?.locationId;
  if (data?.terminal?.id !== id || !Number.isSafeInteger(business) || business < 1 ||
      !Number.isSafeInteger(location) || location < 1 ||
      !data.locations?.some(row => row.id === location && row.businessId === business) ||
      !data.users?.length || data.users.some(row => "passwordHash" in row || "platformRole" in row)) return false;
  if ((env.EZPOS_SYNC_BUSINESS_ID && Number(env.EZPOS_SYNC_BUSINESS_ID) !== business) ||
      (env.EZPOS_SYNC_LOCATION_ID && Number(env.EZPOS_SYNC_LOCATION_ID) !== location)) return false;
  // Older installations have no stored branch pin. Require explicit confirmation
  // of the shop for a replacement instead of silently reassigning the server.
  if (!env.EZPOS_SYNC_BUSINESS_ID || !env.EZPOS_SYNC_LOCATION_ID) {
    if (Number(option("--business-id")) !== business || Number(option("--location-id")) !== location) return false;
  }
  const kept = original.split(/\r?\n/).filter(line =>
    !/^\s*(?:export\s+)?EZPOS_SYNC_(TERMINAL_ID|TERMINAL_SECRET|BUSINESS_ID|LOCATION_ID)\s*=/.test(line));
  const next = [...kept, "EZPOS_SYNC_TERMINAL_ID=" + id, "EZPOS_SYNC_TERMINAL_SECRET=" + secret,
    "EZPOS_SYNC_BUSINESS_ID=" + business, "EZPOS_SYNC_LOCATION_ID=" + location, ""].join("\n");
  const temp = envPath + "." + randomUUID() + ".tmp";
  writeFileSync(temp, next, { mode: 0o600, flag: "wx" });
  try {
    if (readFileSync(envPath, "utf8") !== original) return false;
    renameSync(temp, envPath);
    return true;
  } finally {
    try { unlinkSync(temp); } catch { /* already renamed */ }
  }
}

if (await pair().catch(() => false)) {
  console.log("Verified store and terminal. Restart the LAN service after reviewing the sync pause.");
} else {
  console.error("Pairing failed. Existing configuration preserved. Check HTTPS, store IDs and agent credentials.");
  process.exitCode = 1;
}

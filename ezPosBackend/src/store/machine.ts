import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { env } from "../config/env.js";

// Windows protection is bound to the current service account and machine.
// The development codec allows isolated non-Windows test runners only.
function protect(value: string, open: boolean): string {
  if (process.platform === "win32") {
    const script = `$ErrorActionPreference='Stop'
      Add-Type -AssemblyName System.Security
      $inputBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())
      $outputBytes=[Security.Cryptography.ProtectedData]::${open ? "Unprotect" : "Protect"}($inputBytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
      [Console]::Write([Convert]::ToBase64String($outputBytes))`;
    const result = spawnSync("powershell.exe", ["-NonInteractive", "-NoProfile", "-Command", script],
      { windowsHide: true, encoding: "utf8", timeout: 15000, input: open ? value : Buffer.from(value).toString("base64") });
    if (result.status !== 0 || !result.stdout) throw new Error("Use the Windows service account that enrolled this server.");
    return open ? Buffer.from(result.stdout, "base64").toString() : result.stdout;
  }
  if (env.isProduction) throw new Error("Production enrollment requires Windows account protection.");
  const key = createHash("sha256").update(JSON.stringify([env.jwtSecret, hostname(), userInfo().username])).digest();
  if (open) {
    const bytes = Buffer.from(value, "base64");
    const decoder = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decoder.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decoder.update(bytes.subarray(28)), decoder.final()]).toString();
  }
  const iv = randomBytes(12);
  const encoder = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([encoder.update(value), encoder.final()]);
  return Buffer.concat([iv, encoder.getAuthTag(), encrypted]).toString("base64");
}

export interface StoreIdentity {
  businessId: number;
  locationId: number;
  terminalId: number;
  generation: number;
  machineId: string;
  fingerprint: string;
  origin: string;
  secret: string;
  expiresAt: string;
}
export const seal = (identity: StoreIdentity) => protect(JSON.stringify(identity), false);
export const unseal = (blob: string): StoreIdentity => JSON.parse(protect(blob, true));

export function expectedOrigin() {
  const url = new URL(env.syncCloudUrl);
  const dev = !env.isProduction && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!dev && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.hash || url.search) {
    throw new Error("A trusted cloud HTTPS origin is required.");
  }
  return url.origin;
}

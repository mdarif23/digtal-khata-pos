import { fileURLToPath } from "node:url";
import path from "node:path";
import {readFileSync, lstatSync} from "node:fs";

// Check the entire ordered journal before provisioning any database or role.
// Merged migrations may have non-monotonic timestamps.
export function verifyMigrations(backend) {
  const dir=path.join(backend,"drizzle");
  const {entries}=JSON.parse(readFileSync(path.join(dir,"meta","_journal.json"),"utf8"));
  if(!Array.isArray(entries)||entries.length<255||entries[254]?.tag!=="0254_store_count_scope"||entries[253]?.tag!=="0253_store_team"||entries[252]?.tag!=="0252_store_allowances"||entries[251]?.tag!=="0251_store_work"||entries[250]?.tag!=="0250_store_corrections"||entries[249]?.tag!=="0249_cash_authority"||entries[248]?.tag!=="0248_workday_review"||entries[247]?.tag!=="0247_branch_activity")
    throw Error("Incomplete migration journal.");
  const ticks=new Set(), names=new Set();
  for(const [index,row] of entries.entries()){
    if(row?.idx!==index||!Number.isSafeInteger(row.when)||ticks.has(row.when)||
       typeof row.tag!=="string"||!/^\w[\w-]*$/.test(row.tag)||names.has(row.tag))
      throw Error("Invalid migration journal.");
    ticks.add(row.when);
    names.add(row.tag);
    const info=lstatSync(path.join(dir,row.tag+".sql"),{throwIfNoEntry:false});
    if(!info?.isFile()||!info.size)throw Error("Missing or empty migration "+row.tag);
  }
}

export const backendDir = fileURLToPath(new URL("../ezPosBackend/", import.meta.url));
// Keep writable files outside the signed installation when using services.
const serviceProfile=process.env.EZPOS_STORE_PROFILE_DIR;
if(serviceProfile&&!path.isAbsolute(serviceProfile))throw Error("Use an absolute profile directory.");
export const envPath = path.join(serviceProfile||backendDir, ".env");

export function option(name, fallback = "") {
  const i = process.argv.indexOf(name, 2);
  if (i < 0) return fallback;
  const value = process.argv[i + 1];
  if (!value || value.startsWith("--") || /[\r\n]/.test(value)) throw new Error("Invalid option.");
  return value;
}

export function cloudOrigin(input) {
  const url = new URL(input);
  const local = process.env.NODE_ENV !== "production" && url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid cloud origin.");
  return url.origin;
}

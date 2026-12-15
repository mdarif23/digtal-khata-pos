import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pool } from "../db/schema/index.js";
import { env } from "../config/env.js";
import { expectedOrigin, seal, unseal, type StoreIdentity } from "./machine.js";
import { inspectRuntime } from "./runtime.js";

function machineId() {
  const host = process.platform === "win32" ? execFileSync("powershell.exe",
    ["-NoProfile","-NonInteractive","-Command","(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid"],
    { encoding: "utf8", windowsHide: true }).trim() : hostname();
  if (!host) throw new Error("Missing machine identity.");
  const id = createHash("sha256").update("ezpos-store:" + host).digest("hex");
  return [id.slice(0,8), id.slice(8,12), "4"+id.slice(13,16), "8"+id.slice(17,20), id.slice(20,32)].join("-");
}

async function enroll() {
  if (!env.syncEnabled) throw new Error("Store profile required.");
  const origin = expectedOrigin();
  const client = await pool.connect();
  const prompt = createInterface({ input: stdin, output: stdout });
  try {
    const lock = await client.query("SELECT pg_try_advisory_lock(242,1) AS acquired");
    if (!lock.rows[0].acquired) throw new Error("Stop the store service first.");
    const row = await inspectRuntime(client);
    const code = (process.env.EZPOS_ENROLL_CODE ?? await prompt.question("Enter the manager's one-time store code: ")).trim();
    if (!/^[0-9a-f]{20}$/i.test(code)) throw new Error("Invalid code.");
    const request = async (route: string, body: unknown) => {
      const res = await fetch(origin + "/api/devices/" + route, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000), redirect: "error",
      });
      if (!res.ok) throw new Error("Cloud rejected the request.");
      return (await res.json() as { data: Record<string, unknown> }).data;
    };
    const target = await request("preview", { code });
    const { businessId, locationId, kind } = target;
    if (!["server","replace","rotate"].includes(String(kind)) || !Number.isSafeInteger(businessId) ||
        !Number.isSafeInteger(locationId) || (row.business_id && row.business_id !== businessId) ||
        (row.location_id && row.location_id !== locationId) || (row.credential && kind === "server")) {
      throw new Error("Wrong assignment.");
    }
    const machine = machineId();
    if (kind === "rotate" && (!row.credential || unseal(row.credential).machineId !== machine)) throw new Error("Wrong machine.");
    if (row.prior_store && !row.credential) throw new Error("Legacy stores need reviewed migration.");
    const pending = await client.query(`SELECT 1 FROM sales WHERE synced_at IS NULL
      AND status='completed' AND channel IN ('pos','offline') LIMIT 1`);
    const unsettled = await client.query("SELECT 1 FROM sync_outbox WHERE state<>'acknowledged' LIMIT 1");
    const reviews=await client.query(`SELECT 1 WHERE
      EXISTS(SELECT FROM store_cases s LEFT JOIN case_decisions d ON d.case_id=s.id WHERE d.case_id IS NULL)
      OR EXISTS(SELECT FROM store_work w LEFT JOIN store_delivery d USING(id) WHERE d.confirmed_at IS NULL)
      OR EXISTS(SELECT FROM cash_holds h LEFT JOIN cash_delivery d USING(origin) WHERE d.confirmed_at IS NULL)
      OR EXISTS(SELECT FROM shift_signoffs s LEFT JOIN workday_delivery d ON d.item=s.close_event WHERE d.item IS NULL)
      OR EXISTS(SELECT FROM shift_history h LEFT JOIN shift_delivery d USING(event_id) WHERE d.event_id IS NULL)
      OR EXISTS(SELECT FROM register_sessions WHERE status='open')`);
    if(reviews.rowCount)throw new Error("Finish outstanding cases, shifts and uploads before changing this server.");
    if (unsettled.rowCount || pending.rowCount) throw new Error("Pending local receipts require reconciliation.");
    const expected = String(businessId) + "/" + String(locationId);
    console.log("Destination", origin, target.business, target.location, "Action", kind, "Branch", expected);
    const confirm = process.env.EZPOS_CONFIRM_BRANCH ?? await prompt.question("Type the business/branch IDs shown above to confirm: ");
    if (confirm !== expected) throw new Error("Cancelled.");
    const assignment = await request("server", { code, businessId, locationId, kind, machineId: machine });
    const next = { ...assignment, fingerprint: row.fingerprint, origin } as StoreIdentity;
    if (!next.secret || next.machineId !== machine || next.businessId !== businessId || next.locationId !== locationId ||
        !Number.isSafeInteger(next.generation) || next.generation <= (row.generation ?? 0) ||
        !(Date.parse(next.expiresAt) > Date.now())) throw new Error("Invalid response.");
    const verified = await fetch(origin + "/api/sync/bootstrap/v2", {
      redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + next.secret, "X-Terminal-Id": String(next.terminalId),
        "X-Store-Generation": String(next.generation) },
    });
    if (!verified.ok) throw new Error("Verification failed.");
    const { data } = await verified.json() as { data: { business: { id: number }; terminal: { id: number; locationId: number; generation: number } } };
    if (data.business.id !== businessId || data.terminal.locationId !== locationId ||
        data.terminal.id !== next.terminalId || data.terminal.generation !== next.generation) throw new Error("Unexpected destination.");
    const credential = seal(next);
    if (unseal(credential).secret !== next.secret) throw new Error("Account protection failed.");
    await client.query("BEGIN");
    await client.query(`UPDATE store_runtime SET profile='store',business_id=$1,location_id=$2,agent_id=$3,
        origin=$4,generation=$5,machine_id=$6,credential=$7,valid_until=$8,verified_at=NULL,recovery=true
        WHERE singleton`, [businessId, locationId, next.terminalId, origin, next.generation, machine, credential, next.expiresAt]);
    await client.query("UPDATE store_budget SET generation=$1 WHERE business_id=$2 AND location_id=$3",
      [next.generation, businessId, locationId]);
    await client.query("COMMIT");
    console.log("Verified store assignment. Start the service under this account and wait for a ready health check.");
  } finally {
    prompt.close();
    client.release(true);
  }
}

try { await enroll(); }
catch {
  console.error("Enrollment stopped. Check the destination, service account, code, active process and pending receipts. Preserve this database.");
  process.exitCode = 1;
} finally { await pool.end(); }

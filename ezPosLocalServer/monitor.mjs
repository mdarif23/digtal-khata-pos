// Run periodically under a monitor identity. Send state transitions only.
// The endpoint is configured by the operator, never supplied by a counter.
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {createHash} from "node:crypto";

export function conditions(row,now=Date.now()){
  const problems=[];
  const summary=row.summary??{};
  const time=value=>value?Date.parse(value):NaN;
  const stale=(value,age)=>!Number.isFinite(time(value))||time(value)>now+60000||now-time(value)>age;
  if(stale(row.contact,120000))problems.push("missing_heartbeat");
  if(summary.disputed>0)problems.push("review");
  if(summary.freeMiB==null)problems.push("disk_unknown");
  else if(summary.freeMiB<1024)problems.push("low_disk");
  if(stale(summary.backupVerified,86400000))problems.push("backup_overdue");
  if(summary.certificateExpires&&time(summary.certificateExpires)<now+14*86400000)problems.push("certificate_expiry");
  if(summary.pending>0 && stale(summary.oldest,900000))problems.push("upload_delayed");
  if(summary.counters?.some(c=>c.paired&&stale(c.bridge,120000)))problems.push("bridge_missing");
  if(summary.counters?.some(c=>c.paired&&["missing","unavailable","offline","attention"].includes(c.queue)))problems.push("printer_check");
  if(summary.counters?.some(c=>c.paired&&c.queue==="paper_out"))problems.push("printer_paper_out");
  if(summary.counters?.some(c=>c.paired&&c.queue==="jammed"))problems.push("printer_jam");
  if(summary.shifts>0 && stale(summary.push,900000))problems.push("shift_upload_delayed");
  return problems;
}
export async function notify(endpoint,token,body,send=fetch){
  const url=new URL(endpoint);
  if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash||!token)throw Error("Use protected HTTPS delivery.");
  const response=await send(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),
    headers:{"Content-Type":"application/json","Authorization":"Bearer "+token,"Idempotency-Key":body.id},
    body:JSON.stringify(body)});
  await response.body?.cancel();
  if(!response.ok)throw Error("Alert delivery was not acknowledged.");
}

export async function monitor(client,deliver){
  const {rows}=await client.query(`SELECT t.business_id,t.location_id,t.server_generation,h.summary,h.sampled_at AS contact
    FROM pos_terminals t JOIN store_runtime r ON r.singleton AND r.profile='cloud'
    LEFT JOIN store_health h ON t.business_id=h.business_id AND t.location_id=h.location_id AND t.server_generation=h.generation
    WHERE t.status='active' AND t.is_sync_agent AND t.server_generation IS NOT NULL`);
  let failed=0;
  for(const row of rows){
    const stream="alert:"+row.business_id+":"+row.location_id;
    const lock=await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held",[stream]);
    if(!lock.rows[0].held)continue;
    try{
      const {rows:[last]}=await client.query("SELECT cursor,updated_at FROM sync_state WHERE stream=$1",[stream]);
      const event={branch:row.location_id,business:row.business_id,generation:row.server_generation,problems:conditions(row)};
      const state=JSON.stringify(event);
      if(last?.cursor===state)continue;
      const id=createHash("sha256").update(state+JSON.stringify(last??{})).digest("hex");
      if(last||event.problems.length)await deliver({id,...event});
      await client.query(`INSERT INTO sync_state(stream,cursor) VALUES($1,$2)
        ON CONFLICT(stream) DO UPDATE SET cursor=excluded.cursor,updated_at=now()`,[stream,state]);
    }catch{failed++;}
    finally{await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))",[stream]);}
  }
  if(failed)throw Error("Unacknowledged alerts. Retry on next check.");
  return rows.length;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {Client}=createRequire(new URL("../ezPosBackend/package.json",import.meta.url))("pg");
  const env=process.env;
  if(!env.DATABASE_URL||!env.EZPOS_ALERT_URL||!env.EZPOS_ALERT_TOKEN)throw Error("Missing monitor configuration.");
  const client=new Client({connectionString:env.DATABASE_URL,connectionTimeoutMillis:5000});
  try{
    await client.connect();
    const count=await monitor(client,data=>notify(env.EZPOS_ALERT_URL,env.EZPOS_ALERT_TOKEN,data));
    console.log("Branches checked",count);
  }catch{console.error("Fleet check failed. Check connectivity and alert delivery.");process.exitCode=1;}
  finally{await client.end();}
}

// The key is a separate, randomly generated 32-byte secret. No credential is
// accepted on the command line. Restore is to a new isolated database only.
import {createHash,createHmac,createCipheriv,createDecipheriv,randomBytes} from "node:crypto";
import {createReadStream,createWriteStream} from "node:fs";
import {link,open,unlink,readFile,writeFile} from "node:fs/promises";
import {spawn} from "node:child_process";
import {pipeline} from "node:stream/promises";
import {Writable} from "node:stream";
import {createRequire} from "node:module";
import {join,resolve,isAbsolute} from "node:path";
import {fileURLToPath} from "node:url";

const magic=Buffer.from("EZPOS06\0");
const keyBytes=raw=>{
  if(!/^[0-9a-f]{64}$/i.test(raw??"")) throw Error("Use a separately protected 32-byte recovery key.");
  return Buffer.from(raw,"hex");
};
export async function protect(input,target,key){
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",keyBytes(key),iv);
  cipher.setAAD(magic);
  const temp=target+"."+randomBytes(12).toString("hex")+".partial";
  const handle=await open(temp,"wx",0o600);
  try{
    await handle.writeFile(Buffer.concat([magic,iv]));
    await pipeline(input,cipher,createWriteStream(temp,{fd:handle.fd,autoClose:false}));
    await handle.writeFile(cipher.getAuthTag());
    await handle.sync();
    await handle.close();
    await link(temp,target);
  }finally{await handle.close();await unlink(temp).catch(()=>{});}
}
export async function decrypt(handle,key,output){
  const {size}=await handle.stat();
  if(size<=36) throw Error("Truncated archive");
  const header=Buffer.alloc(20),tag=Buffer.alloc(16);
  await handle.read(header,0,20,0);
  await handle.read(tag,0,16,size-16);
  if(!header.subarray(0,8).equals(magic))throw Error("Wrong archive format");
  const decoder=createDecipheriv("aes-256-gcm",keyBytes(key),header.subarray(8));
  decoder.setAAD(magic);
  decoder.setAuthTag(tag);
  await pipeline(createReadStream("",{fd:handle.fd,start:20,end:size-17,autoClose:false}),decoder,output);
}
export async function verifyBackup(file,key){
  const handle=await open(file,"r");
  try{await decrypt(handle,key,new Writable({write(_data,_encoding,done){done();}}));}
  finally{await handle.close();}
}
function pg(command,args,database,input=false){
  const bin=process.env.EZPOS_PG_BIN;
  if(!bin || !/^([a-z][a-z0-9_]{0,62})$/.test(database)||!["127.0.0.1","::1"].includes(process.env.PGHOST))
    throw Error("Configure a dedicated loopback target.");
  const env={...process.env,PGDATABASE:database};
  delete env.EZPOS_RECOVERY_KEY;
  delete env.EZPOS_ARCHIVE_KEY;
  const child=spawn(join(bin,command+(process.platform==="win32"?".exe":"")),["-w",...args],{
    windowsHide:true,env,stdio:[input?"pipe":"ignore","pipe","ignore"]});
  const done=new Promise((ok,fail)=>{
    child.once("error",fail);
    child.once("close",code=>code===0?ok():fail(Error("Database operation failed. Preserve the original.")));
  });
  return {child,done};
}
async function fileHash(path){
  const hash=createHash("sha256");
  for await(const chunk of createReadStream(path))hash.update(chunk);
  return hash.digest("hex");
}
function authenticate(key,details){
  return createHmac("sha256",keyBytes(key)).update("ezpos-maintenance-v1/"+JSON.stringify(details)).digest("hex");
}
// A repeatable-read snapshot ties the dump and reconciliation checks to the
// same committed state. Never put receipt IDs, totals or customer data in metadata.
async function snapshot(database,fn){
  if(!/^[a-z][a-z0-9_]{0,62}$/.test(database)||!["127.0.0.1","::1"].includes(process.env.PGHOST)||
    !isAbsolute(process.env.EZPOS_PG_BIN??""))throw Error("Use a dedicated local cluster.");
  const {Client}=createRequire(new URL("../ezPosBackend/package.json",import.meta.url))("pg");
  const client=new Client({database,host:process.env.PGHOST,connectionTimeoutMillis:5000});
  await client.connect();
  try{
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const {rows:[identity]}=await client.query("SELECT fingerprint,profile FROM store_runtime WHERE singleton");
    if(identity?.profile!=="store")throw Error("Choose the store database.");
    return await fn(client,identity.fingerprint);
  }finally{await client.end();}
}
const teamTables={store_rules:"id",store_rule_stops:"id",store_reviews:"event"};
const workTables={store_work:"id",store_decisions:"id",store_delivery:"id"};
const cashTables={
  cash_authority:"id",cash_holds:"origin",cash_outcomes:"origin",cash_delivery:"origin",
  sales:"id",sale_items:"id",sale_payments:"id",sale_refunds:"id",sale_refund_items:"id",
  sale_refund_allocations:"id",journal_entries:"id",journal_entry_lines:"id"
};
const replacementTables={
  register_sessions:"id",inventory_batches:"id",serial_numbers:"id",offline_allocations:"id",
  sync_delivery:"singleton",drawer_observations:"command_id"
};
async function evidence(client,key,version=2){
  if(version!==1 && version!==2)throw Error("Unsupported backup evidence version.");
  const records={};
  // Keep pre-0249 source manifests verifiable. New manifests bind the
  // actual sale, refund and accounting records as well as their receipts.
  const work=(await client.query("SELECT to_regclass('public.store_work') AS name")).rows[0].name;
  const cash=(await client.query("SELECT to_regclass('public.cash_authority') AS name")).rows[0].name;
  for(const [table,order] of Object.entries({
    ...(version===2?replacementTables:{}),
    store_branch_limits:"business_id,location_id",...teamTables,
    ...(work?workTables:{}),
    ...(cash?cashTables:{}),
    accepted_receipts:"business_id,sale_id",shift_history:"event_id",register_transactions:"id",
    inventory_stock:"id",sync_outbox:"event_id",store_budget:"business_id,location_id,variant_id",
    branch_activity:"event_id",store_cases:"id",case_decisions:"case_id",shift_signoffs:"close_event",
    workday_delivery:"item",shift_delivery:"event_id",hardware_commands:"id"
  })){
    // Legacy sources can still be inspected before an upgrade.
    if(!(await client.query("SELECT to_regclass($1) AS name",["public."+table])).rows[0].name)continue;
    const h=createHmac("sha256",keyBytes(key)).update("ezpos-evidence-v1/"+table);
    await client.query("DECLARE audit_rows NO SCROLL CURSOR FOR SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS digest FROM public."+table+" t ORDER BY "+order);
    for(;;){
      const page=await client.query("FETCH FORWARD 1000 FROM audit_rows");
      for(const row of page.rows)h.update(row.digest);
      if(page.rowCount<1000)break;
    }
    await client.query("CLOSE audit_rows");
    records[table]=h.digest("hex");
  }
  return records;
}
async function readSource(file,key){
  const record=JSON.parse(await readFile(file+".source.json","utf8"));
  if(authenticate(key,record.details)!==record.signature||record.details.hash!==await fileHash(file))
    throw Error("Backup evidence does not match.");
  return record.details;
}
export async function checkCurrentSource(file,key,database){
  const details=await readSource(file,key);
  return snapshot(database,async(client,fp)=>{
    if(fp!==details.fingerprint||!details.records||JSON.stringify(await evidence(client,key))!==JSON.stringify(details.records))
      throw Error("Store work has changed. Close checkout and create a new backup.");
    const {rows:[journal]}=await client.query(`SELECT
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120037000) AS has247,
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120038000) AS has248,
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120039000) AS has249,
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120040000) AS has250,
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120041000) AS has251,
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120042000) AS has252,
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120043000) AS has253,
      EXISTS(SELECT FROM drizzle.__drizzle_migrations WHERE created_at=1797120044000) AS has254`);
    const reviewTables=["store_cases","case_decisions","workday_delivery","shift_signoffs"];
    if(!journal.has247 || (journal.has254&&!journal.has253) || Object.hasOwn(details.records,"store_branch_limits")!==journal.has254 || (journal.has253&&!journal.has252) || Object.keys(teamTables).some(table=>Object.hasOwn(details.records,table)!==journal.has253) || (journal.has252&&!journal.has251) || (journal.has251&&!journal.has250) || (journal.has250&&!journal.has249) ||
       Object.keys(workTables).some(table=>Object.hasOwn(details.records,table)!==journal.has251) ||
       Object.keys(cashTables).some(table=>Object.hasOwn(details.records,table)!==journal.has249)||reviewTables.some(table=>Object.hasOwn(details.records,table)!==journal.has248))
      throw Error("Inconsistent migration and review tables.");
    return {reviewsInstalled:journal.has248,cashInstalled:journal.has249,workInstalled:journal.has251};
  });
}
export async function compareRecovery(file,key,database){
  if(!/^ezpos_recovery_[a-z0-9_]{1,47}$/.test(database))throw Error("Choose an isolated recovery database.");
  const details=await readSource(file,key);
  if(!details.records)throw Error("Legacy backup needs manual reconciliation.");
  return snapshot(database,async(client,fp)=>{
    const {rows:[result]}=await client.query(`SELECT recovery AND credential IS NULL AND valid_until IS NULL
      AND current_setting('default_transaction_read_only')='on'
      AND NOT EXISTS(SELECT FROM store_access)
      AND NOT EXISTS(SELECT FROM refresh_tokens WHERE revoked_at IS NULL)
      AND NOT EXISTS(SELECT FROM pos_terminals WHERE secret_hash IS NOT NULL OR station_hash IS NOT NULL)
      AND NOT EXISTS(SELECT FROM store_tickets WHERE used_at IS NULL) AS safe
      FROM store_runtime WHERE singleton`);
    if(!result?.safe||fp!==details.fingerprint)throw Error("Check recovery isolation and identity.");
    const actual=await evidence(client,key,details.evidenceVersion??1);
    if(JSON.stringify(actual)!==JSON.stringify(details.records))throw Error("Restore differs from the protected snapshot.");
    return Object.keys(actual);
  });
}
// Only already protected bytes leave the source. Stage in the destination
// directory, publish without replacement, then read the destination back.
export async function mirrorVerified(file,target,verify){
  if(!isAbsolute(file)||!isAbsolute(target)||resolve(file)===resolve(target))throw Error("Choose a separate archive destination.");
  await verify(file);
  const expected=await fileHash(file);
  const stage=target+"."+randomBytes(12).toString("hex")+".partial";
  try{
    await pipeline(createReadStream(file),createWriteStream(stage,{flags:"wx",mode:0o600,flush:true}));
    if(await fileHash(stage)!==expected)throw Error("Archive changed during transfer.");
    try{await link(stage,target);}
    catch(error){if(error.code!=="EEXIST")throw error;}
    if(await fileHash(target)!==expected)throw Error("Conflicting archive at destination.");
    await verify(target);
  }finally{await unlink(stage).catch(()=>{});}
}
export async function mirrorBackup(file,key,target){
  const original=await readSource(file,key);
  await mirrorVerified(file,target,path=>verifyBackup(path,key));
  await mirrorVerified(file+".source.json",target+".source.json",async path=>{
    const details=await readSource(path.slice(0,-12),key);
    if(details.hash!==original.hash)throw Error("Incorrect archive metadata.");
  });
}
export async function verifySource(file,key,fingerprint){
  const details=await readSource(file,key);
  const age=Date.now()-details.started;
  if(!fingerprint||details.fingerprint!==fingerprint||!(age>=0&&age<=86400000))
    throw Error("Wrong backup identity or time.");
  await verifyBackup(file,key);
}
export async function backup(file,key,database){
  keyBytes(key);
  const started=Date.now();
  const stage=file+"."+randomBytes(12).toString("hex")+".staged";
  try{
    const details=await snapshot(database,async(client,fingerprint)=>{
      const {rows:[row]}=await client.query("SELECT pg_export_snapshot() AS id");
      const records=await evidence(client,key);
      const {child,done}=pg("pg_dump",["--format=custom","--no-owner","--no-privileges","--snapshot",row.id,"--dbname",database],database);
      await Promise.all([done,protect(child.stdout,stage,key)]);
      return {fingerprint,started,records,evidenceVersion:2,hash:await fileHash(stage)};
    });
    await verifyBackup(stage,key);
    await link(stage,file);
    await writeFile(file+".source.json",JSON.stringify({details,signature:authenticate(key,details)}),{flag:"wx",mode:0o600});
    if(process.env.EZPOS_REPORT_BACKUP==="true"){
      // This records successful authentication of a local dump, never off-site durability.
      const report=pg("psql",["-X","-v","ON_ERROR_STOP=1","-c",
        "INSERT INTO sync_state(stream) VALUES('backup_verified') ON CONFLICT(stream) DO UPDATE SET updated_at=now()"],database);
      report.child.stdout.resume();
      try {await report.done;} catch {throw Error("Archive written. Backup status could not be recorded.");}
    }
  }finally{await unlink(stage).catch(()=>{});}
}
export async function restore(file,key,target){
  if(!/^ezpos_recovery_[a-z0-9_]{1,47}$/.test(target)) throw Error("Use a new recovery database.");
  await verifyBackup(file,key);
  const handle=await open(file,"r");
  try{
    // Authenticate this exact handle before creating or writing the target.
    await decrypt(handle,key,new Writable({write(_d,_e,done){done();}}));
    await pg("createdb",["--template=template0",target],"postgres").done;
    // Block ordinary clients before any restored grants can exist.
    const restrict=pg("psql",["-X","-v","ON_ERROR_STOP=1","-c","REVOKE CONNECT ON DATABASE "+target+" FROM PUBLIC"],"postgres");
    restrict.child.stdout.resume();
    await restrict.done;
    const {child,done}=pg("pg_restore",["--single-transaction","--no-privileges","--no-owner","--exit-on-error","-d",target],target,true);
    child.stdout.resume();
    await Promise.all([done,decrypt(handle,key,child.stdin)]);
    const quarantine=pg("psql",["-X","-v","ON_ERROR_STOP=1","-c",
      "BEGIN; UPDATE store_runtime SET credential=NULL,recovery=true,verified_at=NULL,valid_until=NULL; DELETE FROM store_access; UPDATE store_tickets SET used_at=now() WHERE used_at IS NULL; UPDATE pos_terminals SET station_hash=NULL,secret_hash=NULL,station_expires_at=NULL,credential_expires_at=NULL; UPDATE refresh_tokens SET revoked_at=now(); ALTER DATABASE "+target+" SET default_transaction_read_only=on; COMMIT;"],target);
    quarantine.child.stdout.resume();
    await quarantine.done;
  }finally{await handle.close();}
}
// Aggregate checks only. Run against the restored snapshot with the same
// evidence and expected identity used by the recovery drill.
export async function qualifyRecovery(file,key,target,expected){
  const source=await readSource(file,key);
  if(!expected||source.fingerprint!==expected||source.evidenceVersion!==2)
    throw Error("Verify the expected store and current backup format.");
  const checked=await compareRecovery(file,key,target);
  return snapshot(target,async (client,fp)=>{
    if(fp!==expected)throw Error("Replacement identity changed.");
    const {rows:[summary]}=await client.query(`SELECT
      (SELECT count(*)::int FROM accepted_receipts) AS receipts,
      (SELECT count(*)::int FROM store_decisions) AS decisions,
      (SELECT count(*)::int FROM sync_outbox WHERE state<>'acknowledged') AS unsent,
      (SELECT count(*)::int FROM store_work w LEFT JOIN store_delivery s USING(id) WHERE s.confirmed_at IS NULL) AS pending_work,
      (SELECT count(*)::int FROM cash_holds h LEFT JOIN cash_delivery d USING(origin) WHERE d.confirmed_at IS NULL) AS pending_returns,
      (SELECT count(*)::int FROM register_sessions WHERE status='open') AS open_shifts,
      (SELECT count(*)::int FROM register_sessions WHERE status='closed' AND counted_cash IS DISTINCT FROM expected_cash) AS cash_variances,
      (SELECT count(*)::int FROM (SELECT entry_id FROM journal_entry_lines GROUP BY entry_id HAVING sum(debit)<>sum(credit)) bad) AS unbalanced,
      (SELECT count(*)::int FROM store_decisions d JOIN store_work w USING(id)
       LEFT JOIN register_transactions t ON t.client_op_id=d.event::text AND t.business_id=w.business_id
         AND t.reference_type='store_work'
       WHERE d.action='completed' AND w.kind IN ('collection','supplier','expense','order','spend')
       AND coalesce(d.instruction->>'amount',w.terms->>'amount')::numeric>0
       AND (t.id IS DISTINCT FROM d.posting_id OR t.session_id IS DISTINCT FROM d.shift_id OR
         t.user_id IS DISTINCT FROM w.actor OR t.amount IS DISTINCT FROM coalesce(d.instruction->>'amount',w.terms->>'amount')::numeric
         OR t.type::text<>CASE WHEN w.kind='collection' THEN 'cash_in' ELSE 'cash_out' END)) AS mismatched_cash,
      (SELECT count(*)::int FROM sales s JOIN sync_outbox o ON o.kind='sale' AND o.local_id=s.id
       AND s.business_id=o.business_id WHERE o.state='acknowledged' AND s.synced_at IS NULL) AS missing_sale_markers,
      (SELECT count(*)::int FROM shift_history h LEFT JOIN shift_delivery d USING(event_id) WHERE d.event_id IS NULL) AS pending_shift_events,
      (SELECT count(*)::int FROM store_cases c LEFT JOIN case_decisions d ON d.case_id=c.id WHERE d.case_id IS NULL) AS open_cases`);
    const {receipts,decisions,...checks}=summary;
    const review=Object.keys(checks).filter(name=>checks[name]!==0);
    return {quarantined:true,tables:checked.length,receipts,decisions,checks,review};
  });
}

export async function recoveryDrill(file,key,target,expected){
  if(!isAbsolute(file)||!expected||!/^ezpos_recovery_[a-z0-9_]{1,47}$/.test(target))
    throw Error("Specify a protected backup, expected identity and new recovery database.");
  const started=Date.now();
  const source=await readSource(file,key);
  if(expected!==source.fingerprint || source.evidenceVersion!==2 || source.started>started ||
    Object.keys(replacementTables).some(table=>!source.records?.[table]))
    throw Error("Verify the backup identity, time and replacement evidence.");
  await restore(file,key,target);
  const tables=await compareRecovery(file,key,target);
  return {quarantined:true,tables:tables.length,snapshotAgeMs:started-source.started,restoreAndCompareMs:Date.now()-started};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [action,file,database]=process.argv.slice(2);
  const key=process.env.EZPOS_RECOVERY_KEY;
  if(action==="backup")await backup(file,key,database);
  else if(action==="verify")await verifyBackup(file,key);
  else if(action==="mirror")await mirrorBackup(file,key,database);
  else if(action==="compare")console.log("Reconciled tables",(await compareRecovery(file,key,database)).length);
  else if(action==="restore")await restore(file,key,database);
  else if(action==="drill")console.log(JSON.stringify(await recoveryDrill(file,key,database,process.env.EZPOS_DATABASE_FINGERPRINT)));
  else if(action==="qualify"){
    const report=await qualifyRecovery(file,key,database,process.env.EZPOS_DATABASE_FINGERPRINT);
    console.log(JSON.stringify(report));
    if(report.review.length)process.exitCode=2;
  }
  else throw Error("Choose backup, verify, mirror, compare, drill, qualify or restore");
  console.log("Completed "+action+". Reconcile before activating any replacement.");
}

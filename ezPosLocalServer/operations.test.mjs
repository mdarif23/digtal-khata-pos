import {test} from "node:test";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {tmpdir} from "node:os";
import {mkdtemp,writeFile,readFile,copyFile,mkdir} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {archiveWal,recoverFile} from "./archive.mjs";
import {mirrorArchive} from "./archive.mjs";
import {conditions,monitor,notify} from "./monitor.mjs";
import {maintenanceReady} from "./maintenance.mjs";
test("an archived WAL name is immutable and authenticated, including on retry",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"wal qa "));
  const key=randomBytes(32).toString("hex");
  const wal="000000010000000000000001";
  const next="000000010000000000000002";
  const src=join(dir,"source"),out=join(dir,"target");
  await writeFile(src,"segment 1");
  await archiveWal(dir,key,wal,src);
  await archiveWal(dir,key,wal,src);
  await recoverFile(dir,key,wal,out);
  assert.equal(await readFile(out,"utf8"),"segment 1");
  await assert.rejects(recoverFile(dir,key,wal,out));
  await writeFile(src,"segment 2");
  await assert.rejects(archiveWal(dir,key,wal,src),/collision/);
  await copyFile(join(dir,wal+".ezpg"),join(dir,next+".ezpg"));
  await assert.rejects(recoverFile(dir,key,next,out+"2"));
  await assert.rejects(archiveWal(dir,key,"../"+wal,src));
});
test("a separate archive copy is read back and rejects conflicts, missing keys and tampering",async()=>{
  const source=await mkdtemp(join(tmpdir(),"wal-source-")),dest=await mkdtemp(join(tmpdir(),"wal-mirror-"));
  const key=randomBytes(32).toString("hex"),name="000000010000000000000001";
  await writeFile(join(source,"input"),"synthetic WAL");
  await archiveWal(source,key,name,join(source,"input"));
  await assert.rejects(mirrorArchive(source,key,name,source));
  await assert.rejects(mirrorArchive(source,undefined,name,dest));
  await mirrorArchive(source,key,name,dest);
  await mirrorArchive(source,key,name,dest);
  await recoverFile(dest,key,name,join(dest,"restored"));
  assert.equal(await readFile(join(dest,"restored"),"utf8"),"synthetic WAL");
  await writeFile(join(dest,name+".ezpg"),"conflict");
  await assert.rejects(mirrorArchive(source,key,name,dest),/Conflicting archive/);
  assert.equal(await readFile(join(dest,name+".ezpg"),"utf8"),"conflict");
});
test("archive_command reports failure until an unavailable required mirror catches up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wal retry "));
  const mirror = join(dir, "destination");
  const input = join(dir, "input");
  const name = "000000010000000000000007";
  const key = randomBytes(32).toString("hex");
  const bytes = randomBytes(8192);
  await writeFile(input, bytes);
  const archive = fileURLToPath(new URL("./archive.mjs", import.meta.url));
  const publish = () => spawnSync(process.execPath, [archive, "archive", name, input], {
    windowsHide: true,
    timeout: 15000,
    encoding: "utf8",
    env: {
      ...process.env,
      EZPOS_ARCHIVE_DIR: dir,
      EZPOS_ARCHIVE_KEY: key,
      EZPOS_ARCHIVE_MIRROR: mirror,
      EZPOS_WAL_REQUIRE_MIRROR: "true",
    },
  });
  const failed = publish();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Archive operation failed/);
  assert.ok(!failed.stderr.includes(key));
  const local = join(dir, name + ".ezpg");
  const encrypted = await readFile(local);
  assert.deepEqual(await readFile(input), bytes);
  await mkdir(mirror);
  for (let retry = 0; retry < 2; retry++) {
    const result = publish();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await readFile(local), encrypted);
    assert.deepEqual(await readFile(join(mirror, name + ".ezpg")), encrypted);
  }
  const restored = join(dir, "recovered");
  await recoverFile(mirror, key, name, restored);
  assert.deepEqual(await readFile(restored), bytes);
});
test("maintenance blocks unknown queues, missing authority and unresolved work",()=>{
  const row={profile:"store",fingerprint:"qa",receipts:0,movements:0,shifts:0,commands:0,unconfirmed:0,reviews:0,signoffs:0,cash:0,work:0};
  assert.equal(maintenanceReady(row,"qa"),true);
  for(const key of ["receipts","movements","shifts","commands","unconfirmed","reviews","signoffs","cash","work"]){
    assert.equal(maintenanceReady({...row,[key]:1},"qa"),false);
    assert.equal(maintenanceReady({...row,[key]:null},"qa"),false);
  }
  assert.equal(maintenanceReady(row,"wrong"),false);
});
test("alerts are aggregate-only, deduplicated, retryable and report recovery",async()=>{
  const row={business_id:1,location_id:2,server_generation:3,contact:null,summary:{freeMiB:10,disputed:1,
    pending:3,private:"exclude",counters:[{paired:true,queue:"missing"}]}};
  const events=[];
  let cursor;
  const client={query:async(sql,args)=>{
    if(sql.includes("FROM pos_terminals"))return {rows:[row]};
    if(sql.includes("pg_try"))return {rows:[{held:true}]};
    if(sql.includes("SELECT cursor"))return {rows:cursor?[{cursor}]:[]};
    if(sql.includes("INSERT INTO"))cursor=args[1];
    return {rows:[]};
  }};
  assert.deepEqual(conditions(row),["missing_heartbeat","review","low_disk","backup_overdue","upload_delayed","bridge_missing","printer_check"]);
  await assert.rejects(monitor(client,async event=>{events.push(event);throw Error("failed");}));
  const send=async e=>events.push(e);
  await monitor(client,send);await monitor(client,send);
  assert.equal(events.length,2);
  assert.equal(events[0].id,events[1].id);
  assert.ok(!JSON.stringify(events).includes("exclude"));
  row.contact=new Date().toISOString();
  row.summary={backupVerified:row.contact,freeMiB:4096};
  await monitor(client,send);
  assert.deepEqual(events[2].problems,[]);
  await assert.rejects(notify("http://example.test","test",events[2]));
  await assert.rejects(notify("https://example.test","test",events[2],async()=>({ok:false})));
  await notify("https://example.test","test",events[2],async(url,opt)=>{assert.equal(opt.redirect,"error");return {ok:true};});
});

test("fleet detects delayed shifts and reported printer faults only on paired counters",()=>{
  const now=new Date().toISOString();
  const summary={backupVerified:now,freeMiB:4096,shifts:1,counters:[
    {paired:true,bridge:now,queue:"paper_out"},{paired:true,bridge:now,queue:"jammed"},
    {paired:false,queue:"offline"}]};
  assert.deepEqual(conditions({contact:now,summary}),["printer_paper_out","printer_jam","shift_upload_delayed"]);
  assert.deepEqual(conditions({contact:now,summary:{...summary,counters:[],push:now}}),[]);
});

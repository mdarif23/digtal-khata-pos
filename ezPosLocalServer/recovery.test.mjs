import {test} from "node:test";
import assert from "node:assert/strict";
import {tmpdir} from "node:os";
import {mkdtemp,readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {Readable} from "node:stream";
import {randomBytes} from "node:crypto";
import {protect,verifyBackup,restore} from "./recovery.mjs";
test("authenticated backup rejects missing keys, corruption, overwrite and live restore",async()=>{
  const folder=await mkdtemp(join(tmpdir(),"ezpos backup "));
  const file=join(folder,"test.bin");
  const key=randomBytes(32).toString("hex");
  const secret="private receipt for fixture";
  await protect(Readable.from([secret]),file,key);
  await verifyBackup(file,key);
  await assert.rejects(verifyBackup(file,undefined));
  await assert.rejects(verifyBackup(file,randomBytes(32).toString("hex")));
  await assert.rejects(restore(file,key,"ezpos_local"));
  await assert.rejects(protect(Readable.from(["other"]),file,key));
  const data=await readFile(file);
  assert.equal(data.includes(secret),false);
  data[21]^=1;
  await writeFile(file,data);
  await assert.rejects(verifyBackup(file,key));
});

test("replacement drill refuses a live database name or missing identity before opening a backup",async()=>{
  const {recoveryDrill}=await import("./recovery.mjs");
  const file=join(tmpdir(),"absent.bank");
  await assert.rejects(recoveryDrill(file,undefined,"ezpos_local","unverified"),/new recovery database/);
  await assert.rejects(recoveryDrill(file,undefined,"ezpos_recovery_test",undefined),/expected identity/);
});

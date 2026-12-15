import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {mkdtemp,mkdir,writeFile} from "node:fs/promises";
import {lifecycle,roles,seal,check,verifyShell,verifyRollback} from "./release.mjs";

import {verifyMigrations,backendDir} from "./common.mjs";
test("release preflight requires the earliest migration as well as the latest markers",async()=>{
  verifyMigrations(backendDir);
  const root=await mkdtemp(join(tmpdir(),"ezpos-journal-"));
  const meta=join(root,"drizzle","meta");
  await mkdir(meta,{recursive:true});
  const entries=Array.from({length:255},(_,idx)=>({idx,tag:idx===254?"0254_store_count_scope":idx===253?"0253_store_team":idx===252?"0252_store_allowances":idx===251?"0251_store_work":idx===250?"0250_store_corrections":idx===249?"0249_cash_authority":idx===248?"0248_workday_review":idx===247?"0247_branch_activity":"migration_"+idx,when:idx}));
  const save=()=>writeFile(join(meta,"_journal.json"),JSON.stringify({entries}));
  await save();
  assert.throws(()=>verifyMigrations(root),/missing or empty migration migration_0/i);
  entries[0].tag="../other";
  await save();
  assert.throws(()=>verifyMigrations(root),/invalid migration journal/i);
  entries.pop();
  await save();
  assert.throws(()=>verifyMigrations(root),/incomplete migration journal/i);
});
test("a missing lazy chunk, stale entry or mixed offline build blocks release",()=>{
  const list=["assets/checkout.js","assets/index.css","assets/index.js"];
  const files=list.map(path=>"pos/dist/"+path);
  const html='<script type="module" crossorigin src="/assets/index.js"></script>';
  verifyShell(files,list,html);
  assert.throws(()=>verifyShell(files.slice(1),list,html),/offline shell/);
  assert.throws(()=>verifyShell(files,list.slice(1),html),/offline shell/);
  assert.throws(()=>verifyShell(files,list,html.replace("index","old")),/offline shell/);
});
test("all three roles reject unknown queues, missing keys and downgrade",()=>{
  for(const role of roles){
    const state={role,version:4,current:3,action:"update",pending:0,openSessions:0,backupVerified:true,keysVerified:true};
    assert.equal(lifecycle(state),"stage");
    for(const change of [{version:2},{pending:null},{pending:1},{openSessions:1},{keysVerified:false},{backupVerified:false}]){
      assert.throws(()=>lifecycle({...state,...change}));
    }
    assert.equal(lifecycle({...state,action:"repair",version:3}),"verify-only");
    assert.equal(lifecycle({...state,action:"replace"}),"isolated");
    assert.equal(lifecycle({...state,action:"uninstall",version:3}),"preserve-data");
  }
});
test("offline release verification checks the trusted key, exact role, every file and unexpected additions",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"দোকান release "));
  await mkdir(join(dir,"bridge/node_modules/koffi"),{recursive:true});
  for(const path of ["bridge/bridge.mjs","node.exe","ezpos-service.exe","bridge/node_modules/koffi/package.json"])await writeFile(join(dir,path),"fixture");
  const keys=generateKeyPairSync("ed25519",{privateKeyEncoding:{type:"pkcs8",format:"pem"},publicKeyEncoding:{type:"spki",format:"pem"}});
  const signed=await seal(dir,"counter",7,keys.privateKey);
  const verify=()=>check(dir,signed,keys.publicKey,"counter",7);
  await verify();
  const pair={currentDir:dir,targetDir:dir,current:await seal(dir,"counter",8,keys.privateKey),
    target:signed,key:keys.publicKey,role:"counter",installed:8,version:7};
  assert.equal((await verifyRollback(pair)).to,7);
  await assert.rejects(verifyRollback({...pair,installed:7}));
  await assert.rejects(verifyRollback({...pair,current:signed}));
  await assert.rejects(verifyRollback({...pair,role:"server"}));
  await assert.rejects(check(dir,signed,keys.publicKey,"combined",7));
  await assert.rejects(check(dir,{...signed,signature:"bad"},keys.publicKey,"counter",7));
  await writeFile(join(dir,"node.exe"),"changed");
  await assert.rejects(verify(),/inventory/);
  await assert.rejects(verifyRollback(pair),/inventory/);
  await writeFile(join(dir,".env"),"private");
  await assert.rejects(verify(),/private/);
});

// Build and verify a release in a separate staging directory. Never sign an
// installed store, data directory or unreviewed source checkout.
import {createHash,createPrivateKey,createPublicKey,sign,verify} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,readdir,readFile,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";

import {verifyMigrations} from "./common.mjs";

export const roles=["counter","server","combined"];
const required={
  server:["node.exe","ezpos-service.exe","ezPosBackend/dist/src/server.js","ezPosBackend/dist/src/store/enroll.js","ezPosBackend/scripts/migrate.mjs",
    "ezPosBackend/drizzle/0246_store_operations.sql","ezPosBackend/drizzle/0247_branch_activity.sql","ezPosBackend/drizzle/0248_workday_review.sql","ezPosBackend/drizzle/0249_cash_authority.sql","ezPosBackend/drizzle/0250_store_corrections.sql","ezPosBackend/drizzle/0251_store_work.sql","ezPosBackend/drizzle/0252_store_allowances.sql","ezPosBackend/drizzle/0253_store_team.sql","ezPosBackend/drizzle/0254_store_count_scope.sql","ezPosBackend/drizzle/meta/_journal.json","ezPosBackend/node_modules/pg/package.json",
    "ezPosLocalServer/common.mjs","ezPosBackend/node_modules/@ezpos/contracts/package.json",
    "ezPosBackend/node_modules/@ezpos/contracts/dist/index.js",
    "ezPosLocalServer/setup.mjs","pos/dist/index.html","pos/dist/sw.js","pos/dist/offline-shell.json"],
  counter:["node.exe","ezpos-service.exe","bridge/bridge.mjs","bridge/node_modules/koffi/package.json"]
};
export function lifecycle({role,action,current,version,backupVerified=false,keysVerified=false,pending=null,openSessions=null}){
  if(!roles.includes(role)||!Number.isSafeInteger(version)||version<1) throw Error("Invalid role or version");
  if(action==="install" && current==null)return "new";
  if(!Number.isSafeInteger(current)||current<1)throw Error("Existing installation required");
  if(action==="repair" && current===version)return "verify-only";
  if(!backupVerified||!keysVerified||pending!==0||openSessions!==0)throw Error("Verify recovery keys, backup, queues and shifts first");
  if(action==="update" && version>current)return "stage";
  if((action==="replace"||action==="restore") && version>=current)return "isolated";
  if(action==="uninstall" && current===version)return "preserve-data";
  throw Error("Unsupported operation or downgrade");
}

async function inventory(dir,sub=""){
  const files=[];
  for(const name of (await readdir(join(dir,sub))).sort()){
    const path=sub?sub+"/"+name:name;
    const file=join(dir,path);
    const info=await lstat(file);
    if(info.isSymbolicLink())throw Error("Remove symbolic links before packaging");
    if(info.isDirectory()){files.push(...await inventory(dir,path));continue;}
    if(!info.isFile() || /^(\.env($|\.)|\.npmrc($|\.)|credentials\.json|pgpass|PG_VERSION)/i.test(name) ||
       /\.(key|pem|pfx|p12|log|dump|bak|sql\.gz|(sqlite3?|db)(-wal|-shm|-journal)?)$/i.test(name))
      throw Error("Unexpected private or non-release file");
    const hash=createHash("sha256");
    for await(const chunk of createReadStream(file))hash.update(chunk);
    files.push({path,sha256:hash.digest("hex"),bytes:info.size});
  }
  return files;
}
export function verifyShell(names,declared,html){
  const expected=names.filter(name=>/^pos\/dist\/assets\/[\w.-]+\.(js|css|woff2)$/.test(name))
    .map(name=>name.slice("pos/dist/".length)).sort();
  const entry=html.match(/<script\b[^>]*\bsrc="\/(assets\/[\w.-]+\.js)"/i)?.[1];
  if(!entry||!expected.includes(entry)||JSON.stringify(declared)!==JSON.stringify(expected))
    throw Error("Missing or mismatched offline shell. Rebuild the POS.");
}
async function manifest(dir,role,version){
  lifecycle({role,version,action:"install"});
  const files=await inventory(dir);
  for(const component of role==="combined"?["server","counter"]:[role]){
    for(const name of required[component]) if(!files.some(f=>f.path===name))throw Error("Missing "+name);
  }
  let schema=254; // Counter packages carry no database.
  if(role!=="counter"){
    schema=verifyMigrations(join(dir,"ezPosBackend"));
    const dist=join(dir,"pos","dist");
    verifyShell(files.map(f=>f.path),JSON.parse(await readFile(join(dist,"offline-shell.json"),"utf8")),
      await readFile(join(dist,"index.html"),"utf8"));
  }
  return {version,role,schema,eventProtocol:1,files};
}
export async function seal(dir,role,version,privatePem){
  const body=await manifest(dir,role,version);
  const key=createPrivateKey(privatePem);
  if(key.asymmetricKeyType!=="ed25519")throw Error("Use an Ed25519 release key");
  return {body,signature:sign(null,Buffer.from(JSON.stringify(body)),key).toString("base64")};
}
export async function check(dir,artifact,publicPem,role,version){
  const key=createPublicKey(publicPem);
  const bytes=Buffer.from(JSON.stringify(artifact.body));
  if(key.asymmetricKeyType!=="ed25519"||!verify(null,bytes,key,Buffer.from(artifact.signature,"base64")))
    throw Error("Invalid release signature");
  if(JSON.stringify(await manifest(dir,role,version))!==bytes.toString())throw Error("Release inventory changed");
}
export async function verifyRollback({currentDir,current,targetDir,target,key,role,version,installed}){
  if(!Number.isSafeInteger(installed)||!Number.isSafeInteger(version)||version<1||version>=installed)
    throw Error("Rollback requires an earlier signed build.");
  await check(currentDir,current,key,role,installed);
  await check(targetDir,target,key,role,version);
  if(current.body.schema!==target.body.schema || current.body.eventProtocol!==target.body.eventProtocol)
    throw Error("Recovery requires matching schema and event protocol.");
  return {role,from:installed,to:version,schema:target.body.schema,protocol:target.body.eventProtocol};
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [action,dir,role,version,key,artifact]=process.argv.slice(2);
  if(action==="seal")await writeFile(artifact,JSON.stringify(await seal(dir,role,Number(version),await readFile(key))),{flag:"wx"});
  else if(action==="verify")await check(dir,JSON.parse(await readFile(artifact,"utf8")),await readFile(key),role,Number(version));
  else if(action==="verify-rollback"){
    const [currentDir,installed,source]=process.argv.slice(8);
    const read=async file=>JSON.parse(await readFile(file,"utf8"));
    console.log(JSON.stringify(await verifyRollback({currentDir,current:await read(source),targetDir:dir,
      target:await read(artifact),key:await readFile(key),role,version:Number(version),installed:Number(installed)})));
  }
  else throw Error("Choose seal, verify or verify-rollback");
}

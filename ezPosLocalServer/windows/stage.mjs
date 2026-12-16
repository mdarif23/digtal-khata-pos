// Run on the isolated Windows build host with fresh production dependencies.
// No live installation or environment file belongs in these directories.
import {cp,copyFile,mkdir,writeFile,readFile,lstat} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {resolve,join,basename} from "node:path";
import {fileURLToPath} from "node:url";

import {verifyMigrations} from "../common.mjs";

const [backend,pos,bridge,out]=process.argv.slice(2);
if(!out || process.platform!=="win32" || process.arch!=="x64")
  throw Error("Use stage.mjs <clean-backend> <pos-dist> <unpacked-bridge> <new-stage> on Windows x64.");
verifyMigrations(backend);
const local=fileURLToPath(new URL("../",import.meta.url));
const target=resolve(out);
const hash=async file=>createHash("sha256").update(await readFile(file)).digest("hex");
if(await hash(process.execPath)!==await hash(join(bridge,"node.exe")))throw Error("Rebuild the bridge with this runtime.");
await mkdir(target);
const copy=async (from,to,include=()=>true)=>cp(from,to,{recursive:true,force:false,errorOnExist:true,
  filter:async path=>{
    if(!include(path))return false;
    if((await lstat(path)).isSymbolicLink())throw Error("Build input must not contain links.");
    return true;
  }});
const server=join(target,"server"),counter=join(target,"counter"),combined=join(target,"combined");
const app=join(server,"ezPosBackend");
await mkdir(join(server,"ezPosLocalServer"),{recursive:true});
await mkdir(join(app,"scripts"),{recursive:true});
await mkdir(counter);
const host=join(server,"ezpos-service.exe");
execFileSync(join(process.env.WINDIR,"Microsoft.NET","Framework64","v4.0.30319","csc.exe"),
  ["/nologo","/platform:x64","/target:exe","/reference:System.ServiceProcess.dll","/out:"+host,join(local,"windows","ServiceHost.cs")],
  {windowsHide:true});
await copyFile(host,join(counter,"ezpos-service.exe"));
await copyFile(process.execPath,join(server,"node.exe"));
await copyFile(process.execPath,join(counter,"node.exe"));
await copy(bridge,join(counter,"bridge"));
for(const part of ["package.json","node_modules","drizzle","scripts/migrate.mjs"])
  await copy(join(backend,part),join(app,part));
// The installed store has no workspace parent. Materialize the shared runtime
// without traversing npm's workspace junctions or shipping development tools.
const root=resolve(backend,"..");
await copy(join(root,"package-lock.json"),join(app,"package-lock.json"));
await copy(join(root,"node_modules","zod"),join(app,"node_modules","zod"));
for(const part of ["package.json","dist"])
  await copy(join(root,"packages","contracts",part),join(app,"node_modules","@ezpos","contracts",part),
    path=>!/[.](?:d[.]ts|tsbuildinfo|map)$/.test(path));
execFileSync(process.execPath,["--input-type=module","-e","import { saleInputV1 } from '@ezpos/contracts'; import 'pg'"],
  {cwd:app,windowsHide:true});
await copy(join(backend,"dist","src"),join(app,"dist","src"),path=>
  !["test","tests","__tests__"].includes(basename(path)) && !/\.(test|spec)\.js$|\.map$|\.d\.ts$/i.test(path));
await copy(pos,join(server,"pos","dist"));
for(const name of ["common.mjs","setup.mjs","pair.mjs","recovery.mjs","maintenance.mjs","archive.mjs","monitor.mjs","receipt-review.sql","DEPLOYMENT.md","OPERATIONS.md"])
  await copyFile(join(local,name),join(server,"ezPosLocalServer",name));
const launcher=(name,commands)=>writeFile(join(server,name+".cmd"),
  ["@echo off","setlocal",'cd /d "%~dp0" || exit /b 1',...commands,"exit /b %errorlevel%",""].join("\r\n"),{flag:"wx"});
await launcher("setup-store",["set EZPOS_PREBUILT=true",'"%~dp0node.exe" ezPosLocalServer\\setup.mjs %*']);
await launcher("enroll-store",['"%~dp0node.exe" ezPosLocalServer\\pair.mjs']);
await launcher("run-store",["cd ezPosBackend || exit /b 1",'"%~dp0node.exe" dist\\src\\server.js']);
await copy(server,combined);
await copy(join(counter,"bridge"),join(combined,"bridge"));
console.log("Three staged roles. Verify inventory and sign each role separately.");

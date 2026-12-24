// PostgreSQL archive_command / restore_command helper for one dedicated store cluster.
// Use a separate key and namespace per cluster. Only authenticate trusted backups.
import {createHash,createHmac,randomUUID} from "node:crypto";
import {createReadStream,createWriteStream} from "node:fs";
import {mkdtemp,readdir,rmdir,open,link,unlink,stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve,isAbsolute} from "node:path";
import {Writable} from "node:stream";
import {fileURLToPath} from "node:url";
import {spawn} from "node:child_process";
import {protect,decrypt,verifyBackup,mirrorVerified} from "./recovery.mjs";

const wal=/^(?:[0-9A-F]{24}(?:\.[0-9A-F]{8}\.backup|\.partial)?|[0-9A-F]{8}\.history)$/;
function identity(dir,key,name){
  if(!isAbsolute(dir)||!/^([0-9a-f]{64})$/i.test(key??"")||!(wal.test(name)||/^base-[a-zA-Z0-9_-]{1,64}$/.test(name)))
    throw Error("Check archive name, protected key and directory.");
  const derived=createHmac("sha256",Buffer.from(key,"hex")).update("ezpos-archive-v1/"+name).digest("hex");
  return {file:join(dir,name+".ezpg"),derived};
}
export async function archiveWal(dir,key,name,input){
  if(!wal.test(name))throw Error("Invalid WAL name");
  const {file,derived}=identity(dir,key,name);
  if(!(await stat(input)).size)throw Error("Empty WAL file");
  const stream=createReadStream(input);
  try{
    await protect(stream,file,derived);
  }catch(error){
    if(error.code!=="EEXIST")throw error;
  }
  // A retry is only successful when the stored plaintext matches this segment.
  const original=createHash("sha256"),copy=createHash("sha256");
  for await(const chunk of createReadStream(input))original.update(chunk);
  const handle=await open(file,"r");
  try{await decrypt(handle,derived,new Writable({write(chunk,_enc,done){copy.update(chunk);done();}}));}
  finally{await handle.close();}
  if(original.digest("hex")!==copy.digest("hex"))throw Error("WAL filename collision. Preserve both sources.");
}
export async function mirrorArchive(dir,key,name,destination){
  const {file,derived}=identity(dir,key,name);
  const target=identity(destination,key,name).file;
  await mirrorVerified(file,target,path=>verifyBackup(path,derived));
}
export async function recoverFile(dir,key,name,target){
  const {file,derived}=identity(dir,key,name);
  const handle=await open(file,"r");
  const stage=target+"."+randomUUID()+".partial";
  try{
    await decrypt(handle,derived,new Writable({write(_chunk,_enc,done){done();}}));
    await decrypt(handle,derived,createWriteStream(stage,{flags:"wx",mode:0o600,flush:true}));
    await link(stage,target);
  }finally{await handle.close();await unlink(stage).catch(()=>{});}
}
export async function baseBackup(dir,key,name){
  if(!name.startsWith("base-")||!isAbsolute(process.env.EZPOS_PG_BIN??"")||!["127.0.0.1","::1"].includes(process.env.PGHOST))
    throw Error("Choose a dedicated local cluster and base name.");
  const {file,derived}=identity(dir,key,name);
  const env={...process.env};
  delete env.EZPOS_ARCHIVE_KEY;delete env.EZPOS_RECOVERY_KEY;
  const staged=file+"."+randomUUID()+".staged";
  // On Windows pg_basebackup's stdout can translate LF to CRLF. Use
  // PostgreSQL's binary tar writer in a protected local scratch directory.
  const scratch=await mkdtemp(join(env.EZPOS_ARCHIVE_SCRATCH||tmpdir(),"ezpos-base-"));
  const tar=join(scratch,"base.tar");
  const child=spawn(join(env.EZPOS_PG_BIN,process.platform==="win32"?"pg_basebackup.exe":"pg_basebackup"),
    ["-w","--format=tar","--wal-method=fetch","--no-manifest","--pgdata",scratch],{windowsHide:true,env,stdio:["ignore","pipe","ignore"]});
  const done=new Promise((ok,fail)=>{
    child.once("error",fail);
    child.once("close",code=>code===0?ok():fail(Error("Base backup failed. Verify replication privileges, retained WAL and tablespaces.")));
  });
  try{
    child.stdout.resume();
    await done;
    const files=await readdir(scratch);
    const length=(await stat(tar)).size;
    if(files.length!==1 || length<1024 || length%512!==0)throw Error("Use a single-tablespace binary archive.");
    await protect(createReadStream(tar),staged,derived);
    await verifyBackup(staged,derived);
    await link(staged,file);
  }finally{
    await unlink(staged).catch(()=>{});
    for(const name of await readdir(scratch)){
      if(/^(?:base|[0-9]+)\.tar$/.test(name))await unlink(join(scratch,name));
    }
    await rmdir(scratch);
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [action,name,path]=process.argv.slice(2);
  const dir=process.env.EZPOS_ARCHIVE_DIR,key=process.env.EZPOS_ARCHIVE_KEY;
  try{
    if(action==="archive"){
      await archiveWal(dir,key,name,path);
      if(process.env.EZPOS_WAL_REQUIRE_MIRROR==="true")
        await mirrorArchive(dir,key,name,process.env.EZPOS_ARCHIVE_MIRROR);
    }
    else if(action==="mirror")await mirrorArchive(dir,key,name,process.env.EZPOS_ARCHIVE_MIRROR);
    else if(action==="recover")await recoverFile(dir,key,name,path);
    else if(action==="base")await baseBackup(dir,key,name);
    else throw Error("Unknown action");
  }catch{console.error("Archive operation failed. Preserve source and check the archive destination, key and available space.");process.exitCode=1;}
}

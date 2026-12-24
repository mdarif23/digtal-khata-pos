import {createHash} from "node:crypto";
import {closeSync,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {dataDir} from "../config/config.js";
import type {BridgeConfig,TerminalCredentials} from "../types.js";

type Outcome="completed"|"unknown_outcome"|"failed";
// Keep the old on-disk layout for service upgrades. Polls read only a bounded
// window of unconfirmed results. A restart or periodic refresh sees any files
// left by a prior process. Never remove a dispatch marker on acknowledgement.
const queues=new Map<string,{ids:Set<number>;scanned:number}>();
export function executionLog(config:BridgeConfig,identity:TerminalCredentials){
  const scope=createHash("sha256").update(JSON.stringify([config.backendUrl,identity.terminalId,identity.pairedAt])).digest("hex");
  const dir=join(dataDir(),"execution",scope);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const marker=(id:number)=>join(dir,String(id)+".started");
  const receipt=(id:number)=>join(dir,String(id)+".result");
  const queue=queues.get(dir)??{ids:new Set<number>(),scanned:0};
  queues.set(dir,queue);
  return {
    begin(id:number){
      if(!Number.isSafeInteger(id)||id<1||existsSync(marker(id))) return false;
      let fd;
      try{fd=openSync(marker(id),"wx",0o600);}
      catch(error){if((error as NodeJS.ErrnoException).code==="EEXIST")return false;throw error;}
      try { writeFileSync(fd,String(Date.now())); fsyncSync(fd); } finally { closeSync(fd); }
      return true;
    },
    record(id:number,status:Outcome){
      const temp=receipt(id)+".tmp";
      writeFileSync(temp,status,{mode:0o600,flush:true});
      renameSync(temp,receipt(id));
      queue.ids.add(id);
    },
    confirmed(id:number){
      if(existsSync(receipt(id)))unlinkSync(receipt(id));
      queue.ids.delete(id);
    },
    pending(){
      const now=Date.now();
      if(!queue.scanned||now<queue.scanned||now-queue.scanned>=60000){
        for(const name of readdirSync(dir)){
          if(!/^[1-9]\d*\.result$/.test(name))continue;
          const id=parseInt(name,10);
          if(!Number.isSafeInteger(id))throw new Error("Invalid saved command number.");
          queue.ids.add(id);
        }
        queue.scanned=now;
      }
      const window:number[]=[];
      for(const id of queue.ids){window.push(id);if(window.length===10)break;}
      const pending:{id:number;status:Outcome}[]=[];
      for(const id of window){
        queue.ids.delete(id);
        if(!existsSync(receipt(id)))continue;
        queue.ids.add(id); // rotate failed acknowledgements to the back
        const status=readFileSync(receipt(id),"utf8");
        if(status!=="completed"&&status!=="failed"&&status!=="unknown_outcome")throw new Error("Invalid saved result");
        pending.push({id,status});
      }
      return pending;
    }
  };
}

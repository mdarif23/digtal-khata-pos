import {verifySource,checkCurrentSource} from "./recovery.mjs";
import {spawnSync} from "node:child_process";
import {join} from "node:path";
import {stat} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";

export function maintenanceReady(row,expected){
  return !!expected && row?.fingerprint===expected && row.profile==="store" &&
    ["receipts","movements","shifts","commands","unconfirmed","reviews","signoffs","cash","work"].every(name=>row[name]===0);
}

export async function preflight(file){
  const env={...process.env};
  const key=env.EZPOS_RECOVERY_KEY;
  delete env.EZPOS_RECOVERY_KEY;
  const age=Date.now()-(await stat(file)).mtimeMs;
  if(age<0 || age>86400000)throw Error("Create a fresh backup after closing checkout.");
  await verifySource(file,key,env.EZPOS_DATABASE_FINGERPRINT);
  if(!env.EZPOS_PG_BIN||!["127.0.0.1","::1"].includes(env.PGHOST)||!/^[a-z][a-z0-9_]{0,62}$/.test(env.PGDATABASE??""))
    throw Error("Use an explicit local database.");
  const {reviewsInstalled,cashInstalled,workInstalled}=await checkCurrentSource(file,key,env.PGDATABASE);
  const sql=`BEGIN READ ONLY;
    SELECT json_build_object('fingerprint',fingerprint,'profile',profile,
      'receipts',(SELECT count(*) FROM sync_outbox WHERE state<>'acknowledged'),
      'movements',(SELECT count(*) FROM shift_history h LEFT JOIN shift_delivery d USING(event_id) WHERE d.event_id IS NULL),
      'shifts',(SELECT count(*) FROM register_sessions WHERE status='open'),
      'commands',(SELECT count(*) FROM hardware_commands h WHERE h.status NOT IN ('expired','failed','completed')
        AND NOT EXISTS(SELECT FROM drawer_observations d WHERE d.command_id=h.id)),
      ${reviewsInstalled?`'reviews',(SELECT count(*) FROM store_cases c LEFT JOIN case_decisions d ON d.case_id=c.id WHERE d.case_id IS NULL),
      'signoffs',(SELECT count(*) FROM shift_signoffs s LEFT JOIN workday_delivery d ON d.item=s.close_event WHERE d.item IS NULL),`:"'reviews',0,'signoffs',0,"}
      ${workInstalled?`'work',(SELECT count(*) FROM store_work w LEFT JOIN store_delivery d USING(id)
        WHERE d.confirmed_at IS NULL),`:"'work',0,"}
      ${cashInstalled?`'cash',(SELECT count(*) FROM cash_holds h LEFT JOIN cash_delivery d USING(origin)
        WHERE d.confirmed_at IS NULL),`:"'cash',0,"}
      'unconfirmed',(SELECT count(*) FROM receipt_status WHERE delivery_state<>'confirmed'))
      FROM store_runtime WHERE singleton;
    COMMIT;`;
  const result=spawnSync(join(env.EZPOS_PG_BIN,process.platform==="win32"?"psql.exe":"psql"),
    ["-X","-w","-qAt","-v","ON_ERROR_STOP=1"],{env,encoding:"utf8",input:sql,windowsHide:true,timeout:30000});
  if(result.status!==0||!maintenanceReady(JSON.parse(result.stdout),env.EZPOS_DATABASE_FINGERPRINT))
    throw Error("Check store identity, unresolved work and open shifts.");
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{await preflight(process.argv[2]);console.log("Maintenance checks passed.");}
  catch{console.error("Backup or store readiness could not be verified.");process.exitCode=1;}
}

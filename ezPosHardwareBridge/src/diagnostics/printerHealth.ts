import {execFile} from "node:child_process";
import {join} from "node:path";

export type QueueState = "listed"|"paper_out"|"jammed"|"offline"|"attention"|"unknown"|"missing"|"unavailable";
export function classifyPrinter(status:string):QueueState {
  const values=status.toLowerCase().split(",").map(s=>s.replace(/\s+/g,""));
  if(values.includes("paperout"))return "paper_out";
  if(values.includes("paperjam"))return "jammed";
  if(values.some(s=>["offline","notavailable","paused"].includes(s)))return "offline";
  if(values.some(s=>["error","dooropen","userintervention","paperproblem","outofmemory","notoner"].includes(s)))return "attention";
  return "listed";
}

// Ask the installed Windows queues only. Never send bytes or redirect to a
// similarly named printer. Some drivers cannot report physical status.
export async function printerStates():Promise<Map<string,QueueState>> {
  if(process.platform!=="win32" || !process.env.SystemRoot)return new Map();
  const program=join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const script=`$ErrorActionPreference='Stop'
    [Console]::OutputEncoding=[Text.Encoding]::UTF8
    $queues=@(Get-Printer | ForEach-Object { @{Name=$_.Name;State=$_.PrinterStatus.ToString()} })
    ConvertTo-Json -InputObject $queues -Compress`;
  return new Promise(resolve=>{
    execFile(program,["-NoProfile","-NonInteractive","-Command",script],
      {windowsHide:true,timeout:5000,maxBuffer:131072,encoding:"utf8"},(error,stdout)=>{
        const states=new Map<string,QueueState>();
        if(!error)try{
          for(const row of JSON.parse(stdout)){
            if(typeof row.Name==="string" && typeof row.State==="string")states.set(row.Name,classifyPrinter(row.State));
          }
        }catch{states.clear();}
        resolve(states);
      });
  });
}
export function printerAdvice(state:QueueState){
  switch(state){
    case "paper_out": return "Load paper, close the cover and verify the last receipt before printing a copy.";
    case "jammed": return "Clear the jam and inspect the last receipt.";
    case "offline": return "Check power, cable and the paused Windows queue.";
    case "attention": return "Check the printer display and Windows queue.";
    case "missing": return "Check the assigned queue under the service account.";
    case "unavailable": return "Check the Windows print spooler.";
    default: return "Physical output still needs verification.";
  }
}

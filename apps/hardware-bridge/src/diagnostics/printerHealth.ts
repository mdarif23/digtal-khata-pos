import {execFile} from "node:child_process";
import {join} from "node:path";
import type { ReceiptPaperSensor } from "../types.js";
import { paperProbe } from "./paperProbe.js";

export type QueueState = "listed"|"paper_out"|"jammed"|"offline"|"attention"|"unknown"|"missing"|"unavailable";
export function classifyPrinter(status:string):QueueState {
  const values=status.toLowerCase().split(",").map(s=>s.replace(/\s+/g,""));
  if(values.includes("paperout"))return "paper_out";
  if(values.includes("paperjam"))return "jammed";
  if(values.some(s=>["offline","notavailable","paused"].includes(s)))return "offline";
  if(values.some(s=>["error","dooropen","userintervention","paperproblem","outofmemory","notoner"].includes(s)))return "attention";
  // Unrecognized driver values cannot establish that a queue is ready.
  const usable = ["normal","printing","processing","busy","waiting","ioactive","warmingup","powersave","tonerlow"];
  return values.every(value => usable.includes(value)) ? "listed" : "unknown";
}

interface QueueSnapshot {
  Name: string;
  State: string;
  Port: string;
  Usb?: "present" | "absent" | "unknown";
  Roll?: number | null;
}

// ESC/POS DLE EOT 4. Reject malformed and ambiguous replies. Bits 2/3
// indicate near-end only. Both bits 5/6 must be set to mean paper out.
export function rollState(value: unknown): QueueState {
  switch (value) {
    case 0x12: case 0x1e: return "listed";
    case 0x72: case 0x7e: return "paper_out";
    default: return "unknown";
  }
}

export function classifyQueue(row: QueueSnapshot, sensor?: ReceiptPaperSensor): QueueState {
  const state = classifyPrinter(row.State);
  if (!/^USB\d+$/i.test(row.Port)) return sensor ? "unknown" : state;
  if (row.Usb === "absent") return "offline";
  if (state === "listed" && row.Usb !== "present") return "unknown";
  if (sensor && state === "listed") {
    if (sensor.queue !== row.Name || sensor.port !== row.Port) return "unknown";
    return rollState(row.Roll);
  }
  return state;
}

// A powered-off USB printer can still report Normal. The USB monitor's
// "Parent Device Id" is often the hub, which stays present with no printer.
// Resolve the exact port's "Device Id". Only an explicitly bound dispatch
// may request roll status. Routine queue polling never sends printer bytes.
export async function printerStates(queue?: string, sensor?: ReceiptPaperSensor):Promise<Map<string,QueueState>> {
  if(process.platform!=="win32" || !process.env.SystemRoot)return new Map();
  if (sensor && (!queue || queue !== sensor.queue || !/^USB\d+$/.test(sensor.port) ||
      !/^VID_[0-9a-f]{4}&PID_[0-9a-f]{4}(&MI_[0-9a-f]{2})?$/i.test(sensor.usbModel))) return new Map();
  const program=join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const script=String.raw`$ErrorActionPreference='Stop'
    $ProgressPreference='SilentlyContinue'
    [Console]::OutputEncoding=[Text.Encoding]::UTF8
    ${sensor ? paperProbe : ""}
    function Get-UsbPresence([string]$port) {
      try {
        $path='HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors\USB Monitor\Ports\'+$port
        $id=(Get-Item -LiteralPath $path).GetValue('Device Id')
        if ($id -isnot [string] -or $id -notmatch '^USB(PRINT)?\\[^\\]+\\[^\\]+$') {return 'unknown'}
        $device=Get-PnpDevice -InstanceId $id -ErrorAction Stop
        if ($device.InstanceId -ne $id -or $device.Present -isnot [bool]) {return 'unknown'}
        if (!$device.Present) {return 'absent'}
        if ($device.Status -eq 'OK') {return 'present'}
      } catch {}
      return 'unknown'
    }
    $target=$env:EZPOS_HEALTH_QUEUE
    $installed=@(if ($target) {Get-Printer -Name ([WildcardPattern]::Escape($target))} else {Get-Printer})
    $queues=@($installed | ForEach-Object {
      $port=$_.PortName
      $row=@{Name=$_.Name;State=$_.PrinterStatus.ToString();Port=$port}
      if ($port -match '^USB\d+$') {$row.Usb=Get-UsbPresence $port}
      if ($env:EZPOS_PAPER_PORT -and $installed.Count -eq 1 -and $row.Usb -eq 'present') {
        $row.Roll=Get-RollStatus $_
      }
      $row
    })
    ConvertTo-Json -InputObject $queues -Compress`;
  return new Promise(resolve=>{
    execFile(program,["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],
      {windowsHide:true,timeout:5000,maxBuffer:131072,encoding:"utf8",
       env:{...process.env,EZPOS_HEALTH_QUEUE:queue??"",EZPOS_PAPER_PORT:sensor?.port??"",
         EZPOS_PAPER_MODEL:sensor?.usbModel??""}},(error,stdout)=>{
        const states=new Map<string,QueueState>();
        if(!error)try{
          for(const row of JSON.parse(stdout)){
            if(typeof row.Name==="string" && typeof row.State==="string" && typeof row.Port==="string"){
              states.set(row.Name,classifyQueue(row,sensor));
            }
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
    case "unknown": return "Printer verification failed. Check the Windows queue and USB connection.";
    default: return "Physical output still needs verification.";
  }
}

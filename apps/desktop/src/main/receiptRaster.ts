import type {BrowserWindow} from "electron";
import {execFile} from "node:child_process";
import {join} from "node:path";
import type {ReceiptPaperSensor} from "@ezpos/windows-printer";

// This 80 mm USB model was verified with a 576-dot ESC/POS raster.
// Keep the normal driver for other models, labels and unbound queues.
export function useReceiptRaster(width:number, printer:string, sensor?:ReceiptPaperSensor) {
  return width===80 && sensor?.queue===printer && /^VID_0FE6&PID_811E$/i.test(sensor.usbModel);
}

const dots=576, stride=dots/8, maxRows=8192;
const invalid="Check printer and paper.";

// Pixels alone come from Chromium. Text can never become an ESC/POS command.
export function receiptBytes(bgra:Buffer, rows:number):Buffer {
  if(!Number.isInteger(rows)||rows<1||rows>maxRows||bgra.length!==dots*rows*4) throw Error(invalid);
  const pixels=Buffer.alloc(rows*stride);
  let ink=0;
  for(let i=0;i<dots*rows;i++){
    const j=i*4;
    if(bgra[j+3]>=128 && bgra[j]*11+bgra[j+1]*59+bgra[j+2]*30<17000){
      pixels[i>>3]|=128>>(i&7);
      ink++;
    }
  }
  if(ink<40 || ink>dots*rows*0.65) throw Error(invalid);
  return Buffer.concat([Buffer.from([27,64,29,118,48,0,stride,0,rows&255,rows>>8]),
    pixels,Buffer.from([10,10,10,10,29,86,0])]);
}

export async function renderReceipt(win:BrowserWindow):Promise<Buffer>{
  const wc=win.webContents;
  const height=await wc.executeJavaScript(`(async()=>{
    const b=document.body;
    b.style.margin='0';
    b.style.zoom=String(576/b.getBoundingClientRect().width);
    await document.fonts.ready;
    return Math.ceil(b.getBoundingClientRect().height);
  })()`);
  if(!Number.isInteger(height)||height<1||height>maxRows) throw Error(invalid);
  win.setContentSize(dots,height);
  const fits=await wc.executeJavaScript(`(async()=>{
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const b=document.body,r=b.getBoundingClientRect();
    return innerWidth>=576 && innerHeight>=${height} && r.width<=577 &&
      r.bottom<=${height}+1 && b.scrollWidth<=b.clientWidth+1 && !!b.innerText.trim();
  })()`);
  if(!fits) throw Error(invalid);
  const image=await wc.capturePage({x:0,y:0,width:dots,height},{stayHidden:true,stayAwake:true});
  if(image.isEmpty()) throw Error(invalid);
  const size=image.getSize();
  if(size.width!==dots||size.height!==height) throw Error(invalid);
  return receiptBytes(image.toBitmap({scaleFactor:1}),height);
}

// Use the installed Windows spooler, bypassing the driver's layout and
// drawer preferences. Never interpolate a queue name or receipt into code.
const script=String.raw`$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ReceiptJob {
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
  private struct Doc { public string name, file, type; }
  [DllImport("winspool.drv", CharSet=CharSet.Unicode)]
  private static extern bool OpenPrinter(string name,out IntPtr handle,IntPtr defaults);
  [DllImport("winspool.drv", CharSet=CharSet.Unicode)]
  private static extern int StartDocPrinter(IntPtr handle,int level,ref Doc doc);
  [DllImport("winspool.drv")] private static extern bool WritePrinter(IntPtr handle,byte[] data,int size,out int written);
  [DllImport("winspool.drv")] private static extern bool EndDocPrinter(IntPtr handle);
  [DllImport("winspool.drv")] private static extern bool AbortPrinter(IntPtr handle);
  [DllImport("winspool.drv")] private static extern bool ClosePrinter(IntPtr handle);
  public static bool Submit(string name,byte[] bytes) {
    IntPtr handle;
    if(!OpenPrinter(name,out handle,IntPtr.Zero)) return false;
    try {
      var doc=new Doc {name="ezPos receipt",file=null,type="RAW"};
      if(StartDocPrinter(handle,1,ref doc)==0) return false;
      int written;
      if(!WritePrinter(handle,bytes,bytes.Length,out written)||written!=bytes.Length) {
        AbortPrinter(handle);
        return false;
      }
      return EndDocPrinter(handle);
    } finally {ClosePrinter(handle);}
  }
}
'@
$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
if(![ReceiptJob]::Submit($env:EZPOS_RECEIPT_QUEUE,$data)){exit 1}
[Console]::Write('accepted')`;

export async function spoolReceipt(printer:string, bytes:Buffer) {
  if(!process.env.SystemRoot || process.platform!=="win32" || !printer.trim() || /[\x00-\x1f\x7f]/.test(printer)) throw Error(invalid);
  const exe=join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  await new Promise<void>((resolve,reject)=>{
    const uncertain=()=>reject(Error("Print outcome unknown. Check the printer before making a copy."));
    const child=execFile(exe,["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],
      {windowsHide:true,timeout:10000,maxBuffer:32768,env:{...process.env,EZPOS_RECEIPT_QUEUE:printer}},
      (err,stdout)=>!err && stdout.trim()==="accepted"?resolve():uncertain());
    if(!child.stdin) return uncertain();
    child.stdin.on("error",uncertain);
    child.stdin.end(bytes.toString("base64"));
  });
}

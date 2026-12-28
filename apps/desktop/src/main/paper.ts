import {renderReceipt,spoolReceipt,useReceiptRaster} from "./receiptRaster";
import {BrowserWindow} from "electron";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {checkWindowsQueue} from "./paperWindows";
import type { ReceiptPaperSensor } from "@ezpos/windows-printer";

const escape=(s:unknown)=>String(s??"").replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
export function paper(r:any,width:58|80,copy:boolean,display=false) {
  const font=readFileSync(join(__dirname,"shell","bangla.woff2")).toString("base64");
  const money=(n:number)=>Number(n).toFixed(2);
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; font-src data:; style-src 'unsafe-inline'">
    <style>@font-face{font-family:Bangla;src:url(data:font/woff2;base64,${font})}
    @page{size:${width}mm auto;margin:0}*{box-sizing:border-box}
    body{margin:auto;padding:3mm;width:${display?"90%":width+"mm"};font:${display?"24px":width===58?"11px":"13px"}/1.45 'Segoe UI',Bangla,sans-serif;overflow-wrap:anywhere}
    h2,p{text-align:center;margin:6px 0}div{display:flex;gap:5px;justify-content:space-between}
    strong{display:block;text-align:right;border-top:1px dashed;margin-top:10px;padding:8px 0;font-size:1.25em}</style>
    <h2>${escape(r.business?.name??"ezPos")}</h2><p>${copy?"COPY · ":""}${escape(r.invoiceNumber)}</p>
    <p>${escape(r.saleDate)}</p><hr>
    ${r.items.map((item:any)=>`<div><span>${escape(item.productName)} × ${escape(item.quantity)}</span><b>${money(item.lineTotal)}</b></div>`).join("")}
    <strong>Total · ${escape(r.business?.currency??"BDT")} ${money(r.finalTotal)}</strong>
    <div>Paid <b>${money(r.paidAmount)}</b></div><div>Change <b>${money(r.change)}</b></div>
    <p lang="bn">ধন্যবাদ</p>`;
}
export async function showPaper(win:BrowserWindow,html:string) {
  await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html));
  await win.webContents.executeJavaScript("document.fonts.ready.then(()=>true)");
}
// A menu copy, a counter document and checkout share one receipt device.
// Never leave a second output waiting to run after the cashier has moved on.
let receiptBusy=false;
export async function printReceipt(html:string,width:58|80,printer?:string,sensor?:ReceiptPaperSensor) {
  if (receiptBusy) throw Error("Receipt output busy.");
  receiptBusy=true;
  try { await printPaper(html, printer, {role:"receipt", width, sensor}); }
  finally { receiptBusy=false; }
}

export async function printLabel(bitmap:string, copies:number, printer?:string) {
  const rows = 296, rowBytes = 49, stride = 52;
  const invalid = "Invalid label bitmap or copies.";
  if (!Number.isInteger(copies) || copies < 1 || copies > 50 ||
      typeof bitmap !== "string" || bitmap.length !== 4 * Math.ceil(rows * rowBytes / 3)) throw Error(invalid);
  const pixels = Buffer.from(bitmap, "base64");
  if (pixels.length !== rows * rowBytes || pixels.toString("base64") !== bitmap) throw Error(invalid);

  // Top-down 1-bit BMP. Each row is DWORD aligned. Index 0 is white,
  // index 1 black, so the MSB-first raster needs no inversion or scaling.
  const bmp = Buffer.alloc(62 + rows * stride);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(62, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(rowBytes * 8, 18);
  bmp.writeInt32LE(-rows, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(1, 28);
  bmp.fill(255, 54, 57);
  for (let y = 0; y < rows; y++) pixels.copy(bmp, 62 + y * stride, y * rowBytes, (y + 1) * rowBytes);
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">
    <style>@page{size:50mm 38mm;margin:0}html,body{margin:0;padding:0;overflow:hidden}
    img{display:block;position:absolute;left:0.5mm;top:0.5mm;width:49mm;height:37mm;image-rendering:pixelated}</style>
    <img alt="" src="data:image/bmp;base64,${bmp.toString("base64")}">`;
  await printPaper(html, printer, {role:"label", copies});
}

type Output = {role:"receipt"; width:58|80; sensor?:ReceiptPaperSensor} | {role:"label"; copies:number};

async function printPaper(html:string, printer:string|undefined, output:Output) {
  const selection = `Check the selected ${output.role} printer.`;
  if (typeof printer !== "string" || !printer.trim() || /[\x00-\x1f\x7f]/.test(printer)) throw Error(selection);
  const raster=output.role==="receipt" && useReceiptRaster(output.width,printer,output.sensor);
  const win=new BrowserWindow({show:false,...(raster && {frame:false,width:576,useContentSize:true}),webPreferences:{...(raster && {offscreen:true,backgroundThrottling:false}),sandbox:true,nodeIntegration:false,
    contextIsolation:true,webSecurity:true,devTools:false}});
  try {
    win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
    await showPaper(win,html);
    let pageSize: Electron.Size | undefined;
    let bytes:Buffer|undefined;
    if (output.role === "label") {
      await win.webContents.executeJavaScript("document.images[0].decode().then(()=>true)");
      pageSize = {width:50000, height:38000};
    } else if (raster) {
      bytes=await renderReceipt(win);
    } else {
      const height=await win.webContents.executeJavaScript("document.body.scrollHeight");
      pageSize = {width:output.width*1000, height:Math.max(60000, Math.ceil(height*25400/96)+4000)};
    }
    const queues = await win.webContents.getPrintersAsync().catch(()=>[]);
    const matches = queues.filter(p=>p.name.toLowerCase()===printer.toLowerCase());
    if (matches.length !== 1 || matches[0].name !== printer) throw Error(selection);
    await checkWindowsQueue(printer,output.role==="receipt" ? output.sensor : undefined,output.role==="label");
    if(bytes) return await spoolReceipt(printer,bytes);
    const uncertain = "Print outcome unknown. Check the printer before making a copy.";
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error(uncertain)),30000);
      const finish=(success:boolean)=>{
        clearTimeout(timer);
        if (success) resolve();
        else reject(Error(uncertain));
      };
      try {
        win.webContents.print({deviceName:printer,silent:true, margins:{marginType:"none"}, pageSize,
          ...(output.role === "label" && {copies:output.copies, printBackground:true,
            pagesPerSheet:1, pageRanges:[{from:0,to:0}], duplexMode:"simplex" as const})},
          finish);
      } catch { finish(false); }
    });
  } finally {win.destroy();}
}

import {BrowserWindow} from "electron";
import {readFileSync} from "node:fs";
import {join} from "node:path";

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
    <div>Cash <b>${money(r.paidAmount)}</b></div><div>Change <b>${money(r.change)}</b></div>
    <p lang="bn">ধন্যবাদ</p>`;
}
export async function showPaper(win:BrowserWindow,html:string) {
  await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html));
  await win.webContents.executeJavaScript("document.fonts.ready.then(()=>true)");
}
export async function printReceipt(html:string,width:58|80,printer?:string) {
  const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});
  try {
    await showPaper(win,html);
    if (!printer || !(await win.webContents.getPrintersAsync()).some(p=>p.name===printer))
      throw Error("Check the selected receipt printer.");
    const height=await win.webContents.executeJavaScript("document.body.scrollHeight");
    await new Promise<void>((resolve,reject)=>win.webContents.print({deviceName:printer,silent:true,
      margins:{marginType:"none"}, pageSize:{width:width*1000,height:Math.max(60000,Math.ceil(height*25400/96)+4000)}},
      success=>success?resolve():reject(Error("Check printer and paper."))));
  } finally {win.destroy();}
}

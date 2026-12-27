import {contextBridge,ipcRenderer} from "electron";
const call=(name:string,...args:unknown[])=>ipcRenderer.invoke(name,...args);
if (location.host==="setup") {
  contextBridge.exposeInMainWorld("pilot",{
    info:()=>call("info"), login:(details:unknown)=>call("login",details),
    resume:()=>call("resume"),
    printer:(name:string,width:number,labelPrinter?:string,sensor?:unknown,autoDrawer?:boolean)=>
      call("printer",name,width,labelPrinter,sensor,autoDrawer),
    support:()=>call("support")
  });
}
if (location.host==="register") {
  contextBridge.exposeInMainWorld("ezposDesktop",{
    tracking:ipcRenderer.sendSync("tracking"),
    customerLookup:ipcRenderer.sendSync("customerLookup"),
    offlineEnabled:ipcRenderer.sendSync("offlineEnabled"),
    offlineCash:(cmd:unknown)=>call("offlineCash",cmd),
    advanced:ipcRenderer.sendSync("advanced"),
    delivery:ipcRenderer.sendSync("delivery"),
    pricing:ipcRenderer.sendSync("pricing"),
    baskets:ipcRenderer.sendSync("baskets"),
    deskTools:ipcRenderer.sendSync("deskTools"),
    officeTools:ipcRenderer.sendSync("officeTools"),
    stockTools:ipcRenderer.sendSync("stockTools"),
    tradeTools:ipcRenderer.sendSync("tradeTools"),
    cashTools:ipcRenderer.sendSync("cashTools"),
    counter:ipcRenderer.sendSync("counter"),
    terminalId:ipcRenderer.sendSync("terminal"),
    autoDrawer:ipcRenderer.sendSync("autoDrawer"),
    recovery:()=>call("recovery"),
    checkpointCart:(cart:unknown[],key:string|null)=>ipcRenderer.sendSync("checkpointCart",cart,key),
    draft:()=>call("draft"),saveCart:(cart:unknown[],key:string|null)=>call("saveCart",cart,key),
    pending:()=>call("pending"),freeze:(order:unknown,cart:unknown[])=>call("freeze",order,cart),
    finish:(id:string,applied:boolean)=>call("finish",id,applied),
    counterDocument:(mode:"copy"|"print",body:string)=>call("counterDocument",mode,body),
    ...(ipcRenderer.sendSync("canPrintLabels") ? {printLabel:(bitmap:string)=>call("printLabel",bitmap)} : {}),
    print:(id:number,copy:boolean)=>call("print",id,copy),lock:()=>call("lock")
  });
}

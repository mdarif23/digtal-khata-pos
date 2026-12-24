import {readFileSync,statSync} from "node:fs";
import {createServer} from "node:https";
import {X509Certificate} from "node:crypto";
import {BlockList,isIPv4} from "node:net";
import {join} from "node:path";
import {posDistribution} from "../distribution.js";
import express from "express";

let certificateExpiry: string | null = null;
export function storeCertificateExpiry() { return certificateExpiry; }

// Opt-in for packaged branches. The existing proxy topology remains available.
export function storeEndpoint(api:express.Express,origin:string){
  const address=new URL(origin);
  if(address.protocol!=="https:" || origin!==address.origin) throw new Error("Use the exact HTTPS store origin.");
  const root = posDistribution(process.cwd(), process.env.EZPOS_POS_DIST);
  if(!statSync(join(root,"index.html")).isFile()) throw new Error("Install the local POS build.");
  const cert=readFileSync(process.env.EZPOS_TLS_CHAIN??"");
  const leaf=new X509Certificate(cert);
  if(!(isIPv4(address.hostname)?leaf.checkIP(address.hostname):leaf.checkHost(address.hostname)) ||
     Date.parse(leaf.validTo)<=Date.now() || Date.parse(leaf.validFrom)>Date.now()) throw new Error("Check store certificate name and lifetime.");
  const networks=new BlockList();
  networks.addAddress("127.0.0.1");
  for(const range of (process.env.EZPOS_STORE_NETWORKS??"").split(",").filter(Boolean)){
    const [ip,prefix,extra]=range.trim().split("/");
    if(!ip || !isIPv4(ip) || !prefix || extra!==undefined || !/^\d+$/.test(prefix) || +prefix<8 || +prefix>32)
      throw new Error("Use explicit IPv4 store networks.");
    networks.addSubnet(ip,+prefix);
  }
  const front=express();
  front.disable("x-powered-by");
  front.use((req,res,next)=>{
    const peer=req.socket.remoteAddress?.replace(/^::ffff:/,"");
    if(!peer || !isIPv4(peer)||!networks.check(peer)||req.headers.host?.toLowerCase()!==address.host ||
      (req.headers.origin && req.headers.origin!==origin)) return res.sendStatus(403);
    res.set({"X-Content-Type-Options":"nosniff","Referrer-Policy":"same-origin","Content-Security-Policy":"frame-ancestors 'self'"});
    if(/^\/(api|healthz|downloads)(\/|$)/.test(req.path))return api(req,res,next);
    return next();
  });
  front.get("/config.js",(_req,res)=>res.type("js").set("Cache-Control","no-store")
    .send('window.ezposConfig={apiUrl:"/api",storeMode:true};'));
  front.use(express.static(root,{dotfiles:"deny",redirect:false,index:false}));
  front.get(/.*/, (req,res)=>{
    if(req.path.includes(".")||!req.accepts("html"))return res.sendStatus(404);
    return res.set("Cache-Control","no-cache").sendFile(join(root,"index.html"));
  });
  const server = createServer({cert,key:readFileSync(process.env.EZPOS_TLS_KEY??""),minVersion:"TLSv1.2"},front);
  certificateExpiry = new Date(leaf.validTo).toISOString();
  return server;
}

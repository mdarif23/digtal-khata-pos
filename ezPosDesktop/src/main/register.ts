import { safeStorage } from "electron";
import { randomBytes,randomUUID } from "node:crypto";
import { existsSync,readFileSync,writeFileSync,renameSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { InstalledSession,DeviceAccessDenied,type DeviceVault,type DeviceTransport } from "../../../packages/pos-core/src/access/installed.js";
import {officeJournal} from "../../../packages/pos-core/src/office.js";
import {stockJournal} from "../../../packages/pos-core/src/stockOperations.js";
import {tradeJournal,usedBasket} from "../../../packages/pos-core/src/trade.js";
import {registerJournal} from "../../../packages/pos-core/src/register.js";
import * as cash from "../../../packages/pos-core/src/checkout/allowances.js";
import { Journal, checkout } from "./journal";
import { waitForWindowsProfile } from "./profile";

type Stored = Awaited<ReturnType<DeviceVault["read"]>>;
type Target = {origin:string;businessId:number;locationId:number;terminalId:number};
type Secrets = {
  device:{installationId:string;installationKey:string;platform:"windows"};
  target?: Target; session:Stored; printer?:string; width?:58|80;
};
const id=z.number().int().positive().max(2147483647);
const offlineCommand=z.discriminatedUnion("action",[
  z.object({action:z.literal("list")}).strict(),
  z.object({action:z.literal("reserve"),items:z.array(z.object({
    variantId:id, quantity:z.number().int().min(1).max(99999),
  }).strict()).min(1).max(50)}).strict(),
  z.object({action:z.literal("sell"),key:z.string().uuid(),cash:z.number().int().positive().max(9999999999)}).strict(),
  z.object({action:z.literal("return"),key:z.string().uuid()}).strict(),
  z.object({action:z.literal("sync")}).strict(),
]);
class OfflineRejection extends Error {}
export const login=z.object({origin:z.string().url().max(256),businessId:id,locationId:id,terminalId:id,
  email:z.string().email(),password:z.string().min(1).max(128),code:z.string().regex(/^[a-f0-9]{20}$/i).optional(),
  reconciled:z.literal(true)}).strict();

const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
const denied=(message:string,status=403)=>json({message},status);
export function validOrigin(input:string) {
  const url=new URL(input);
  if (url.username || url.password || url.pathname!=="/" || url.search || url.hash ||
    !(url.protocol==="https:" || (url.protocol==="http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname))))
    throw Error("Use the approved HTTPS server origin.");
  return url.origin;
}

export class Register {
  readonly ready: Promise<boolean>;
  private file:string;
  private data:Secrets;
  private client?:InstalledSession;
  private busy=false;
  private identity:any;
  private refreshing?:Promise<void>;
  constructor(folder:string,readonly db:Journal) {
    if (!safeStorage.isEncryptionAvailable()) throw Error("Windows protected storage is unavailable.");
    this.file=join(folder,"device.bin");
    if (existsSync(this.file)) {
      this.data=JSON.parse(safeStorage.decryptString(readFileSync(this.file)));
      this.ready=Promise.resolve(true);
    } else {
      if (db.summary().recorded) throw Error("Recover the original installation before pairing.");
      this.data={device:{installationId:randomUUID(),installationKey:randomBytes(32).toString("base64url"),platform:"windows"},session:null};
      this.ready=this.prepareVault(folder).then(()=>true,()=>false);
    }
    if (this.data.target) this.client=this.connect(this.data.target.origin);
  }
  private async prepareVault(folder:string) {
    if (process.platform==="win32") {
      // Initialize encryption without committing a device identity yet.
      safeStorage.encryptString("ezPos profile check");
      await waitForWindowsProfile(folder);
    }
    this.persist(this.data);
  }
  private persist(next:Secrets) {
    writeFileSync(this.file+".tmp",safeStorage.encryptString(JSON.stringify(next)),{flush:true});
    renameSync(this.file+".tmp",this.file);
    this.data=next;
  }
  info() {
    return {target:this.data.target, canResume:!!this.data.session, printer:this.data.printer, width:this.data.width??80,
      ...this.db.summary()};
  }
  async setPrinter(printer:string,width:58|80) {
    if (!await this.ready) throw Error("Check protected storage.");
    this.persist({...this.data,printer,width});
  }
  get scope() {
    const s=this.data.session?.snapshot;
    if (!this.identity || !s) throw Error("Sign in to the original counter.");
    return JSON.stringify([this.data.target!.origin,s.destination,s.businessId,s.locationId,s.terminalId,s.installationId,s.userId]);
  }
  get terminal() { return this.data.target?.terminalId; }
  private operations(scope:string){
    return registerJournal(()=>this.db.read(scope,"register-history")??{},state=>this.db.cache(scope,"register-history",state));
  }
  private office(scope:string){
    return officeJournal(()=>this.db.read(scope,"office-history")??{},state=>this.db.cache(scope,"office-history",state));
  }
  get tracking(){return this.identity?.tracking === true;}
  get customerLookup(){return this.identity?.customerLookup === true;}
  get advanced(){return this.identity?.advanced === true;}
  get delivery(){return this.identity?.delivery === true;}
  get pricing(){return this.identity?.pricing === true;}
  get baskets(){return this.identity?.baskets === true;}
  get deskTools(){return this.identity?.deskTools===true;}
  get officeTools(){return !!this.identity && (!!this.identity.officeTools||!!this.office(this.scope).read().pending);}
  private stock(scope:string){
    return stockJournal(()=>this.db.read(scope,"stock-history")??{},state=>this.db.cache(scope,"stock-history",state));
  }
  get stockTools(){return !!this.identity && (!!this.identity.stockTools||!!this.stock(this.scope).read().pending);}
  private trade(scope:string){
    return tradeJournal(()=>this.db.read(scope,"trade-history")??{},state=>{
      const previous=this.db.read(scope,"trade-history")?.pending;
      this.db.saveTrade(scope,state,!!previous&&!!state.last&&previous.key===state.last.key&&usedBasket(state.last));
    });
  }
  get tradePending(){return !!this.identity && !!this.trade(this.scope).read().pending;}
  get tradeTools(){return !!this.identity && (!!this.identity.trade||this.tradePending);}
  get cashTools(){return !!this.identity&&(!!this.identity.registerOperations||!!this.operations(this.scope).read().pending);}
  get counter() {return this.identity?.counter;}
  get locked() {return !this.identity;}
  private async request(origin:string,path:string,body?:unknown,token?:string,shift?:number) {
    const target=this.data.target;
    return fetch(origin+"/api"+path,{method:body===undefined?"GET":"POST",redirect:"error",
      signal:AbortSignal.timeout(15000),
      headers:{"Content-Type":"application/json",...(shift?{"X-Register-Session-Id":String(shift)}:{}),...(token && target?{
        Authorization:"Bearer "+token,"X-Business-Id":String(target.businessId),
        "X-Location-Id":String(target.locationId),"X-Terminal-Id":String(target.terminalId)
      }:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  private connect(origin:string) {
    const auth=async(path:string,body:unknown)=>{
      const r=await this.request(origin,"/auth/device/"+path,body);
      if (r.status===401||r.status===403) throw new DeviceAccessDenied();
      if (!r.ok) throw Error("Verify the server, counter and pairing code.");
      return (await r.json()).data;
    };
    const transport:DeviceTransport={origin,login:v=>auth("login",v),refresh:v=>auth("refresh",v),logout:v=>auth("logout",v)};
    return new InstalledSession({installation:async()=>this.data.device,read:async()=>this.data.session,
      replace:async session=>this.persist({...this.data,session})},transport,Date.now);
  }
  private async identify() {
    const target=this.data.target!, s=this.data.session!;
    const r=await this.request(target.origin,"/auth/device/register",undefined,s.accessToken);
    if (!r.ok) throw new DeviceAccessDenied();
    const profile=(await r.json()).data;
    if (profile.user.id!==s.snapshot.userId || profile.location.id!==target.locationId ||
      profile.terminalId!==target.terminalId || profile.businesses[0].businessId!==target.businessId)
      throw new DeviceAccessDenied();
    this.identity=profile;
  }
  async unlock(raw?:unknown) {
    if (!await this.ready) throw Error("Check protected storage.");
    if (this.busy || this.identity) throw Error("Register is busy.");
    this.busy=true;
    try {
      const start=performance.now();
      if (raw) {
        const {origin:input,businessId,locationId,terminalId,email,password,code}=login.parse(raw);
        const origin=validOrigin(input);
        const target={origin,businessId,locationId,terminalId};
        if (this.data.target && JSON.stringify(target)!==JSON.stringify(this.data.target))
          throw Error("Return to the original counter.");
        const profile=await this.request(origin,"/store/profile");
        if (!profile.ok || !(await profile.json()).windowsPilot) throw Error("Windows sign-in is paused.");
        if (this.data.session) await this.client!.logout().catch(()=>{});
        this.client=this.connect(origin);
        await this.client.signIn({businessId,locationId,terminalId},{email,password,...(code?{code}:{})});
        this.persist({...this.data,target});
      } else await this.client!.refresh();
      await this.identify();
      const s=this.data.session!.snapshot;
      this.clock.anchor(start,s.issuedAt,s.expiresAt);
    } finally {this.busy=false;}
  }
  async lock() {
    if (this.busy) throw Error("Check the payment before leaving.");
    this.clock.reset();
    this.identity=undefined;
    if (this.data.session) await this.client?.logout().catch(()=>{});
  }
  private clock=cash.trustedClock();
  get offlineEnabled() {
    return !!this.identity && (!!this.identity.offlineCash || this.db.hasOffline(this.scope));
  }
  async offline(raw:unknown) {
    if(!this.offlineEnabled) throw Error("Offline pilot unavailable.");
    const command=offlineCommand.parse(raw);
    const scope=this.scope, session=this.data.session!, s=session.snapshot;
    const identity=cash.ticketScope(s);
    const ledger=cash.allowances(this.db.offlineStorage(),scope,identity);
    if(command.action==="list")return ledger.list();
    if(this.busy)throw Error("Check the previous operation.");
    this.busy=true;
    try {
      const origin=this.data.target!.origin;
      const call=async<T>(path:string,body:unknown):Promise<T>=>{
        const r=await this.request(origin,"/auth/device/windows/"+path,body,this.data.session!.accessToken);
        if(!r.ok){
          if(r.status===401 || r.status===403)this.clock.reset();
          if([400,403,409,422].includes(r.status))throw new OfflineRejection();
          throw Error("Reconnect and sync.");
        }
        return (await r.json()).data;
      };
      if(command.action==="reserve" || command.action==="sell"){
        this.office(scope).clear();
        this.stock(scope).clear();
        this.trade(scope).clear();
        if(this.db.pending(scope) || this.operations(scope).read().pending)
          throw Error("Check the pending checkout.");
      }
      if(command.action==="reserve"){
        if(!this.identity.offlineCash)throw Error("New reservations paused.");
        const r=await this.request(origin,"/sessions/current",undefined,session.accessToken);
        if(!r.ok)throw Error("Check the shift.");
        const shift=(await r.json()).data;
        if(shift?.status!=="open" || shift.terminalId!==s.terminalId || shift.locationId!==s.locationId)
          throw Error("Open this register.");
        const request:cash.Basket={pricingVersion:2,key:randomUUID(),shiftId:id.parse(shift.id),items:command.items};
        ledger.begin(request);
        const start=performance.now();
        try {
          const ticket=await call<cash.Ticket>("reserve",request);
          if(ticket.key!==request.key)throw Error("Check the original reservation.");
          ledger.accept(ticket);
          this.clock.anchor(start,ticket.verified,s.expiresAt);
        } catch(e){
          if(e instanceof OfflineRejection)ledger.rejectRequest(request.key);
          throw e;
        }
      } else if(command.action==="sell"){
        const access=await this.client!.offline(s);
        if(!["pos.create_sale","cash_register.view","products.view"].every(p=>access.permissions.includes(p)))
          throw new DeviceAccessDenied();
        ledger.sell(command.key,command.cash,this.clock.now);
      } else if(command.action==="return"){
        ledger.surrender(command.key);
      } else {
        await cash.reconcile(ledger,async req=>{
          const result=await call<cash.Ticket|{key:string;scope:string;state:"cancelled"}>("recover",req);
          if(result.scope!==identity || result.key!==req.key) throw Error("Reservation changed.");
          if("state" in result){
            if(result.state!=="cancelled")throw Error("Verify reservation.");
            ledger.rejectRequest(req.key);
          } else ledger.accept(result);
        },call,e=>e instanceof OfflineRejection);
      }
      return ledger.list();
    } finally {this.busy=false;}
  }

  async freeze(record:unknown,cart:unknown[]) {
    if (this.busy) throw Error("Wait for the register.");
    const active=this.scope;
    const s=this.data.session!.snapshot;
    this.office(active).clear();
    this.stock(active).clear();
    this.trade(active).clear();
    if(this.operations(active).read().pending)throw Error("Check the outstanding register operation.");
    const order=checkout.parse(record);
    if(order.payload.delivery && !this.delivery)throw Error("Review delivery on a connected register.");
    if (this.identity.accessMode!=="full" || !this.identity.businesses[0].permissions.includes("pos.create_sale") ||
        order.scope!=="cart:"+s.userId+":"+s.businessId+":t"+s.terminalId+":checkout:"+s.locationId)
      throw Error("Verify the signed-in cashier and register.");
    // Pin the accepting shift before recording. A restart may only recover
    // this shift's original operation, even when a new drawer has opened.
    this.busy=true;
    try {
      const res=await this.request(this.data.target!.origin,"/sessions/current",undefined,this.data.session!.accessToken);
      if (!res.ok) throw Error("Verify the current shift.");
      const shift=(await res.json()).data;
      if (active!==this.scope || shift?.status!=="open" || shift.locationId!==s.locationId ||
          shift.terminalId!==s.terminalId) throw Error("Open the register on this counter.");
      this.db.freeze(active,order,cart,[],id.parse(shift.id));
    } finally {this.busy=false;}
  }
  async api(req:Request,url:URL) {
    if (!this.identity || !this.data.session) return denied("Sign in again.",401);
    const path=url.pathname.slice(4);
    const scope=this.scope;
    const post=req.method==="POST";
    if (!post && req.method!=="GET") return denied("Unavailable in this pilot.");
    if (post && path==="/auth/refresh") {
      // Access and refresh secrets never cross into the React renderer.
      if (!this.refreshing) this.refreshing=(async()=>{
        await this.client!.refresh();
        await this.identify();
      })().finally(()=>{this.refreshing=undefined;});
      await this.refreshing;
      return json({accessToken:"local-register"});
    }
    if (path==="/auth/me") return json(this.identity);
    if (path==="/auth/logout" && post) return json({success:true});
    if (path==="/accessible-locations") return json({data:[this.identity.location]});
    const selling=post && path==="/sales";
    const drawer=post && path==="/hardware/commands";
    const office=post&&path==="/auth/device/office";
    const stock=post&&path==="/auth/device/stock";
    const trade=post&&path==="/auth/device/trade";
    const operations=post&&path==="/auth/device/operations";
    const history=this.operations(scope);
    const basket=post&&path==="/auth/device/baskets";
    if(basket&&(!this.baskets||history.read().pending||this.db.summary().pending))
      return denied("Check basket access and resolve pending payments first.",409);
    const allowed=post ? /^\/(auth\/device\/baskets|auth\/device\/desk|auth\/device\/office|auth\/device\/stock|auth\/device\/trade|auth\/device\/operations|auth\/device\/register\/(assist|lookup)|sales(\/quote)?|variants\/batch-snapshots|registers\/\d+\/open|sessions\/\d+\/close|hardware\/commands)$/ :
      /^\/(products|product\/(select-options|variant-options)|variants|categories|brands|units|tax-rates|customers|pos-settings|receipt-settings|document-settings|speed-keys|registers(\/denominations)?|sessions\/current|sales\/delivery-zones|sync\/operations|hardware\/commands\/(\d+|request\/[a-f0-9-]+))$/;
    const sellingUnits=!post && this.advanced && /^\/variant\/[1-9]\d*\/sell-units$/.test(path);
    if (!sellingUnits && !allowed.test(path)) return denied("This task is unavailable on the Windows pilot.",404);
    if (post && /^\/(sessions|registers)\//.test(path) && this.db.summary().pending)
      return denied("Check the pending receipt before changing shifts.",409);
    if(post&&!operations&&history.read().pending&&(/^\/(sessions|registers)\//.test(path)||path==="/auth/device/register/assist"))
      return denied("Check the pending register operation.",409);
    // Quotes and batch lookups use POST but never write a register. A
    // debounced quote must not block opening a shift or release its lock.
    const writing=post && path!=="/auth/device/desk" && path!=="/auth/device/register/lookup" && path!=="/sales/quote" && path!=="/variants/batch-snapshots";
    if (writing && this.busy) return denied("Check the previous operation.",425);
    if (writing) this.busy=true;
    try {
      const body=post? await req.json():undefined;
      if (scope!==this.scope) throw Error("Register changed.");
      // A receipt saved on this device can still need acknowledgement while
      // the server sees only an unused grant or no reservation at all.
      if(post && ((operations && body.action==="close") || /^\/sessions\/\d+\/close$/.test(path))){
        const state=this.db.recovery(scope);
        if(state.offline||state.reserved)return denied("Sync offline cash and return unused baskets before closing.",409);
      }
      const desk=this.office(scope);
      const officeCheck=office&&body.action==="recover";
      const officeWrite=office&&!["local","menu","list","recover"].includes(body.action);
      if(office&&body.action==="local")return json({data:desk.read()});
      if(officeCheck&&(!desk.read().pending||desk.read().pending?.key!==body.key))return denied("Check the original expense or order.",409);
      if(writing&&!officeCheck&&desk.read().pending)return denied("Check the previous expense or order.",409);
      const inventory=this.stock(scope);
      const stockCheck=stock&&body.action==="recover";
      const stockWrite=stock&&!["local","menu","list","recover"].includes(body.action);
      if(stock&&body.action==="local")return json({data:inventory.read()});
      if(stockCheck&&(!inventory.read().pending||inventory.read().pending?.key!==body.key))return denied("Check the original stock action.",409);
      if(writing&&!stockCheck&&inventory.read().pending)return denied("Check the previous stock action.",409);
      const trades=this.trade(scope);
      if(officeWrite){
        if(this.db.summary().pending||history.read().pending||trades.read().pending)return denied("Check the previous transaction.",409);
        desk.start(body);
      }
      if(stockWrite){
        if(this.db.summary().pending||history.read().pending||trades.read().pending)return denied("Check the previous transaction.",409);
        inventory.start(body);
      }
      const check=trade&&body.action==="recover";
      // Previews never reserve a recovery key or bypass an unresolved transaction.
      const preview=trade&&["previewExchange","previewPricing"].includes(body.action);
      const submit=trade&&!preview&&!["local","lookup","status","recover"].includes(body.action);
      if(trade&&body.action==="local")return json({data:trades.read()});
      if(check&&(!trades.read().pending||trades.read().pending?.key!==body.key))return denied("Check the original payment.",409);
      if(submit||preview){
        if(this.db.summary().pending||history.read().pending||trades.read().pending)return denied("Check the previous transaction.",409);
        if(submit)trades.start(body);
      }else if(!trade&&writing&&trades.read().pending)return denied("Check the pending sale or reversal.",409);
      const recovery=operations&&body.action==="recover";
      const journalled=operations&&!["local","status","invoices","recover"].includes(body.action);
      if(operations){
        if(body.action==="local")return json({data:history.read()});
        if(recovery&&(!history.read().pending||history.read().pending?.key!==body.key))return denied("Check the original operation.",409);
        if(journalled){
          if(this.db.summary().pending||history.read().pending)return denied("Resolve the outstanding receipt first.",409);
          history.start(body);
        }
      }
      if (drawer) {
        const command=z.object({terminalId:z.literal(this.terminal!),type:z.literal("drawer_open"),
          requestId:z.string().uuid(),saleId:id}).strict().parse(body);
        this.db.claimDrawer(scope,command.saleId,command.requestId);
      }
      const frozen=selling?this.db.sending(scope,body):null;
      const reply=await this.request(this.data.target!.origin,path+url.search,frozen?.payload??body,this.data.session.accessToken,
        frozen?this.db.read(scope,"shift"):undefined);
      const value=await reply.json();
      if (scope!==this.scope) throw Error("Register changed.");
      if(officeWrite||officeCheck){
        if(reply.ok)desk.resolve(value.data,officeCheck);
        else if(officeWrite&&[400,403,404,409,422].includes(reply.status))desk.reject(body.key);
      }
      if(stockWrite||stockCheck){
        if(reply.ok)inventory.resolve(value.data,stockCheck);
        else if(stockWrite&&[400,403,404,409,422].includes(reply.status))inventory.reject(body.key);
      }
      if(trade&&(submit||check)){
        if(reply.ok)trades.resolve(value.data,check);
        else if(submit&&[400,403,404,409,422].includes(reply.status))trades.reject(body.key);
      }
      if(operations&&(journalled||recovery)){
        if(reply.ok)history.resolve(value.data,recovery);
        else if(journalled&&[400,403,404,409,422].includes(reply.status))history.reject(body.key);
      }
      if (frozen) {
        const key=frozen.payload.idempotencyKey;
        if (reply.status===201) this.db.confirm(scope,key,value.data);
        else if (frozen.first && [400,403,404,409,422].includes(reply.status)) this.db.reject(scope,key);
        else if (reply.status!==401) return denied("Check the original receipt before trying again.",503);
      }
      if (reply.ok && path==="/products") {
        try { this.db.cache(scope,"products"+url.search,{updatedAt:Date.now(),value}); }
        catch { return denied("Check local storage before accepting cash.",507); }
      }
      return json(value,reply.status);
    } finally { if (writing) this.busy=false; }
  }
}

import { z } from "zod";
import { pool } from "../../db/schema/index.js";
import { ForbiddenError, ConflictError } from "../../utils/handleError.js";
import { listNotifications, markRead } from "../../services/notifications.js";
import { createDemandRequest } from "../demandTracker/demand.service.js";
import { normalizeDemandKey } from "../demandTracker/demandMatching.js";
import { createDemandRequestSchema } from "../demandTracker/demand.schemas.js";
import { createPairingCode, hasDisplayBindings, isDisplayConnected, pushPayload, revokeDisplay } from "../cfd/cfd.service.js";
import { registerAccess, registerEnabled } from "./registerOperations.js";

const id=z.number().int().positive().max(2147483647);
const schema=z.discriminatedUnion("action",[
  z.object({action:z.literal("status")}).strict(),
  z.object({action:z.literal("request"),name:z.string().trim().min(1).max(100),
    quantity:z.number().int().min(1).max(9999),key:z.uuid()}).strict(),
  z.object({action:z.literal("read"),id}).strict(),
  z.object({action:z.literal("pair")}).strict(),
  z.object({action:z.literal("show"),id,total:z.number().positive().max(99999999.99).multipleOf(.01)}).strict(),
  z.object({action:z.literal("clear"),id}).strict(),
  z.object({action:z.literal("revoke"),id}).strict(),
]);
const deny=()=>new ForbiddenError("Check your register permissions.");
type Actor=Awaited<ReturnType<typeof registerAccess>>;

async function alerts({b,l,u,can}:Actor){
  if(!can("inventory.view") || !can("products.view")) return [];
  const rows=await listNotifications(b,u,100);
  return rows.filter(n=>(n.kind==="low_stock" || n.kind==="out_of_stock") && !n.readAt &&
    (n.payload as {locationId?:unknown}|null)?.locationId===l)
    .slice(0,15).map(({id,title})=>({id,title}));
}

async function displays({b,l,t}:Actor){
  const result=await pool.query<{id:number;name:string}>(
    "SELECT d.id,d.name FROM native_display_bindings n JOIN cfd_displays d ON d.business_id=n.business_id AND d.id=n.display_id "+
    "WHERE n.business_id=$1 AND n.location_id=$2 AND n.terminal_id=$3 AND d.status='active' ORDER BY d.id DESC",
    [b,l,t]);
  return result.rows.map(row=>({...row,connected:isDisplayConnected(row.id)}));
}

// A request made under an old name is moved to the survivor by a merge.
// Resolve the entire chain for both new submissions and lost-response retries.
async function demandName(b:number,name:string){
  const result=await pool.query<{name:string}>(`
    WITH RECURSIVE aliases AS (
      SELECT id,name,merged_into_id FROM product_demands WHERE business_id=$1 AND normalized_key=$2
      UNION
      SELECT d.id,d.name,d.merged_into_id FROM product_demands d
        JOIN aliases a ON a.merged_into_id=d.id WHERE d.business_id=$1
    )
    SELECT name FROM aliases WHERE merged_into_id IS NULL`,[b,normalizeDemandKey(name)]);
  return result.rows[0]?.name ?? name;
}

export async function registerDesk(header:string|undefined,body:unknown){
  const actor=await registerAccess(header);
  if(!await registerEnabled()) throw deny();
  const {b,l,u,t,can}=actor;
  const cmd=schema.parse(body);
  const demand=can("demand.request.create");
  const stock=can("inventory.view") && can("products.view");
  const manage=can("settings.edit");
  if(cmd.action==="request"){
    if(!demand) throw deny();
    const data=createDemandRequestSchema.parse({name:await demandName(b,cmd.name),quantity:cmd.quantity,clientToken:cmd.key});
    const result=await createDemandRequest(b,l,data,u);
    // Concurrent submissions can lose the unique-token insert race and return
    // an existing request alongside the losing command's demand.
    if(result.request.locationId!==l || result.request.recordedBy!==u || result.request.quantity!==cmd.quantity ||
       result.request.demandId!==result.demand.id ||
       (result.replayed && normalizeDemandKey(result.demand.name)!==normalizeDemandKey(data.name)))
      throw new ConflictError("Check the original request.");
    return {saved:true};
  }
  if(cmd.action==="read"){
    if(!(await alerts(actor)).some(row=>row.id===cmd.id)) throw deny();
    await markRead(b,u,[cmd.id]);
    return {read:true};
  }
  const display=can("pos.create_sale") && await hasDisplayBindings();
  if(cmd.action==="status") return {
    demand,stock,display,manage,setup:can("settings.view"),alerts:await alerts(actor),screens:display?await displays(actor):[],
  };
  if(!display) throw deny();
  if(cmd.action==="pair") return createPairingCode(b,u,{locationId:l,terminalId:t});
  if(!(await displays(actor)).some(row=>row.id===cmd.id)) throw deny();
  if(cmd.action==="revoke"){
    if(!manage) throw deny();
    await revokeDisplay(b,cmd.id);
    return {revoked:true};
  }
  // Share the confirmed amount only. No free text, customer, receipt or payment
  // details cross the display boundary, and reconnects start with a blank screen.
  const total=cmd.action==="show"?cmd.total:0;
  return pushPayload(b,cmd.id,{
    status:total?"cart":"idle",transient:true,businessName:"",logoUrl:null,idleMessage:null,promoMessage:null,
    items:[],discountTotal:0,vatTotal:0,grandTotal:total,paidTotal:0,dueTotal:0,
  },true);
}

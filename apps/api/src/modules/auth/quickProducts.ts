import { z } from "zod";
import { pool } from "../../db/schema/index.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../../utils/handleError.js";
import { resolveLayout, saveLayout } from "../speedKeys/speedKeys.service.js";
import { advancedEnabled } from "../pricing/registerPricing.js";
import { catalogPage, current, till } from "./androidCheckout.js";

const id = z.number().int().positive().max(2147483647);
const tile = z.object({
  variantId:id, label:z.string().trim().min(1).max(40),
  color:z.enum(["slate","blue","green","amber","red","purple","teal"]),
  sortOrder:z.number().int().nonnegative(),
}).strict();
export const saveQuick = z.object({action:z.literal("saveQuick"), tiles:z.array(tile).max(60)}).strict();

export async function savePersonalKeys(businessId:number,userId:number,tiles:z.infer<typeof tile>[]) {
  if (!advancedEnabled()) throw new ForbiddenError("Connected speed keys unavailable.");
  const ids = tiles.map(t=>t.variantId);
  if (new Set(ids).size!==ids.length) throw new BadRequestError("Choose each variant once.");
  const valid = await pool.query(`
    SELECT v.id FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    WHERE v.business_id=$1 AND v.id=ANY($2::int[]) AND p.status='active' AND v.status='active'
  `,[businessId,ids]);
  if(valid.rowCount!==ids.length) throw new BadRequestError("Remove unavailable products before saving.");
  return saveLayout(businessId,userId,"user",userId,tiles.map((t,sortOrder)=>({...t,sortOrder})));
}

const command = z.discriminatedUnion("action",[
  z.object({action:z.literal("keys"),shiftId:id}).strict(),
  z.object({action:z.literal("pick"),shiftId:id,variantId:id}).strict(),
  saveQuick.extend({shiftId:id}),
]);
export async function quickProducts(header:string|undefined,input:unknown) {
  const s=await till(header,"pos.view","pos.create_sale","products.view");
  const cmd=command.parse(input);
  if(!advancedEnabled()) throw new ForbiddenError("Connected speed keys unavailable.");
  if ((await current(s))?.id!==cmd.shiftId) throw new ConflictError("Refresh your current shift.");
  if(cmd.action==="saveQuick") return savePersonalKeys(s.businessId,s.userId,cmd.tiles);
  const keys=await resolveLayout(s.businessId,s.userId,s.terminalId);
  if(cmd.action==="keys") return keys;
  if(!keys.some(k=>k.variantId===cmd.variantId)) throw new ConflictError("Refresh your speed keys.");
  const page=await catalogPage(s,{tracked:"1"},cmd.variantId);
  if(!page.items[0] || page.items[0].id!==cmd.variantId) throw new ConflictError("Refresh the product catalog.");
  return page.items[0];
}

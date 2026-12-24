import {sql} from "drizzle-orm";
import {z} from "zod";
import type {Request,Response} from "express";
import {db,pool} from "../db/schema/index.js";
import {env} from "../config/env.js";
import {getBusinessId} from "../middleware/business.js";
import {getLocationId} from "../middleware/location.js";
import {recordAuditInTx,type Tx} from "../services/audit.js";
import {storeIdentity} from "../store/runtime.js";
import {sha256OfJson} from "../utils/canonicalJson.js";
import {ConflictError,ForbiddenError} from "../utils/handleError.js";
import {sendSafeError} from "../utils/safeError.js";
import type {Work,Decision} from "./work.js";
import type {Instruction} from "./allowances.js";

const id=z.number().int().positive();
const limit=z.number().positive().max(50000).refine(x=>x===Number(x.toFixed(2)));
export const plan=z.strictObject({employee:id,each:limit,daily:limit,threshold:limit,repeat:z.boolean(),renewDays:z.number().int().min(0).max(7)});
export const team=plan.extend({issuer:id,rule:z.uuid(),previous:z.uuid().optional()});
export const review=z.strictObject({reviewer:id,at:z.iso.datetime(),expires:z.iso.datetime(),digest:z.string().regex(/^[a-f0-9]{64}$/)});
export function ensure(ok:unknown,message:string):asserts ok{if(!ok)throw new ConflictError(message);}
const permissions:Record<string,string[]>={
  collection:["customers.edit","customers.view_ledger","cash_movement.create"],
  supplier:["suppliers.edit","suppliers.view_ledger","cash_movement.create"],
  spend:["expenses.create","expenses.pay","cash_movement.create"],
  order:["purchases.create","purchases.receive","suppliers.edit","cash_movement.create"],
  count:["inventory.adjust"],dispatch:["inventory.transfer"]
};
export async function allowed(tx:Tx,b:number,l:number,user:number,kind:string,manager=false){
  const r=(await tx.execute(sql`SELECT r.slug,
    ARRAY(SELECT DISTINCT p.key FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id
      JOIN roles rr ON rr.id=rp.role_id WHERE rr.business_id=m.business_id AND (rp.role_id=m.role_id OR
        rp.role_id IN (SELECT role_id FROM user_roles WHERE business_id=m.business_id AND user_id=m.user_id))) AS keys
    FROM business_memberships m JOIN users u ON u.id=m.user_id JOIN roles r ON r.id=m.role_id
    WHERE m.business_id=${b} AND m.user_id=${user} AND m.status='active' AND u.is_active
      AND (r.slug='owner' OR EXISTS(SELECT FROM user_location_assignments WHERE business_id=${b} AND location_id=${l} AND user_id=${user}))
      AND (NOT ${env.syncEnabled} OR EXISTS(SELECT FROM store_access WHERE user_id=${user} AND expires_at>now()))
    FOR SHARE OF m,u`)).rows[0];
  if(!r)return false;
  if(r.slug==="owner")return true;
  const keys=r.keys as string[];
  const required=permissions[kind];
  if(!required)return false;
  const approval=({count:"inventory.approve_adjustment",spend:"expenses.approve",dispatch:"inventory.transfer_approve",
    supplier:"suppliers.approve_payment",order:"suppliers.approve_payment"} as Record<string,string>)[kind]??"pos_terminal.manage";
  return [...required,...(manager?[approval]:[])].every(key=>keys.includes(key)||keys.includes("*"));
}
export function exposure(i:Instruction){
  if(i.type==="order")return i.lines.reduce((n,x)=>n+Math.round(100*x.cost)*x.quantity,0)/100;
  if(i.type==="count")return Math.abs(i.expected-i.observed);
  if(i.type==="dispatch")return i.quantity;
  return i.amount;
}
export async function reserveLimit(tx:Tx,b:number,l:number,kind:string,day:string,p:z.infer<typeof plan>,amount:number){
  ensure(permissions[kind] && await allowed(tx,b,l,p.employee,kind),"Verify this employee’s active branch assignment and transaction permissions.");
  ensure(p.each<=p.daily && amount<=p.daily && (!p.repeat||["collection","supplier"].includes(kind)),
    "Check the employee limits and repeat payment option.");
  // The active terminal is locked during issuance. Outstanding reservations
  // consume headroom before a store is allowed to spend offline.
  const cash=!["count","dispatch"].includes(kind);
  const result=(await tx.execute(sql`SELECT coalesce(sum(CASE WHEN d.action='released' THEN 0
    WHEN d.id IS NULL THEN (w.terms->>'amount')::numeric
    WHEN w.kind='order' THEN (SELECT sum((i->>'cost')::numeric*(i->>'quantity')::numeric) FROM jsonb_array_elements(d.instruction->'lines') i)
    WHEN w.kind='count' THEN abs((d.instruction->>'expected')::numeric-(d.instruction->>'observed')::numeric)
    ELSE coalesce(d.instruction->>'amount',d.instruction->>'quantity')::numeric END),0) AS used,
    min((w.terms->'team'->>'daily')::numeric) AS cap FROM store_work w LEFT JOIN store_decisions d USING(id)
    WHERE w.business_id=${b} AND w.location_id=${l} AND w.actor=${p.employee} AND w.terms ? 'team'
      AND w.terms->'allowance'->>'day'=${day} AND (w.kind NOT IN ('count','dispatch'))=${cash}`)).rows[0]!;
  ensure(Math.round(100*Number(result.used))+Math.round(amount*100)<=Math.round(Math.min(p.daily,Number(result.cap??p.daily))*100),
    "Daily limit already allocated. Reconcile outstanding work first.");
}

function identity(w:Work,d:Decision){
  return sha256OfJson({id:w.id,event:d.event,operator:w.actor,counter:d.counter_id,shift:d.shift_id,instruction:d.instruction});
}
export function needsReview(w:Work,i:Instruction){
  return !!w.terms.team && (exposure(i)>=w.terms.team.threshold || (i.type==="count"&&i.observed>i.expected));
}
export async function prepareReview(tx:Tx,w:Work,d:Decision){
  const old=(await tx.execute(sql`SELECT * FROM store_reviews WHERE event=${d.event} FOR UPDATE`)).rows[0];
  if(old){
    ensure(old.work_id===w.id && old.counter_id===d.counter_id && old.shift_id===d.shift_id &&
      sha256OfJson(old.instruction)===sha256OfJson(d.instruction),"Approval details changed. Request a new review.");
    ensure(old.accepted!==false && new Date(old.expires_at as string).getTime()>Date.now(),"Approval expired or declined.");
    if(!old.accepted)return false;
    d.review={reviewer:Number(old.reviewer),at:new Date(old.reviewed_at as string).toISOString(),
      expires:new Date(old.expires_at as string).toISOString(),digest:identity(w,d)};
    return true;
  }
  await tx.execute(sql`INSERT INTO store_reviews(event,work_id,counter_id,shift_id,instruction,expires_at)
    VALUES(${d.event},${w.id},${d.counter_id},${d.shift_id},${JSON.stringify(d.instruction)}::jsonb,
      least(now()+interval '5 minutes',${w.expires_at}::timestamptz))`);
  await recordAuditInTx(tx,{businessId:w.business_id,locationId:w.location_id,actorUserId:w.actor,entityType:"location",
    entityId:w.location_id,action:"store.review_requested",metadata:{event:d.event,id:w.id}});
  return false;
}
export async function verifyTeam(tx:Tx,w:Work,d:Decision,remote:boolean){
  const p=w.terms.team,i=d.instruction;
  if(!p||!i){ensure(!d.review,"Unexpected approval.");return;}
  const b=w.business_id,l=w.location_id;
  ensure(p.employee===w.actor && await allowed(tx,b,l,w.actor,w.kind),"Assigned employee access changed.");
  const valid=remote?await tx.execute(sql`SELECT FROM store_rules WHERE id=${p.rule} AND business_id=${b}
    AND location_id=${l} AND generation=${w.generation} AND actor=${w.actor} AND issuer=${p.issuer}
    AND (disabled_at IS NULL OR disabled_at>${d.recorded_at}) FOR SHARE`):
    await tx.execute(sql`SELECT 1 WHERE NOT EXISTS(SELECT FROM store_rule_stops WHERE id=${p.rule})`);
  ensure(valid.rowCount && exposure(i)<=p.each,"Allocation stopped or transaction limit exceeded.");
  if(!needsReview(w,i)){ensure(!d.review,"Unexpected approval.");return;}
  const r=d.review;
  ensure(r && r.reviewer!==w.actor && r.digest===identity(w,d) && r.at>=w.issued_at && r.at<=d.recorded_at &&
    r.expires>d.recorded_at && Date.parse(r.expires)-Date.parse(r.at)<=300000 &&
    await allowed(tx,b,l,r.reviewer,w.kind,true),"An independent current approval is required.");
}

export async function storeTeam(req:Request,res:Response){
  const b=getBusinessId(req),l=getLocationId(req),actor=req.user!.id;
  const store=env.syncEnabled;
  if(!store && req.membership?.roleSlug!=="owner")return res.sendStatus(403);
  res.set("Cache-Control","no-store");
  try{
    if(req.method==="GET"){
      if(!store){
        const staff=await pool.query(`SELECT u.id,u.full_name AS name,r.slug FROM users u JOIN business_memberships m ON m.user_id=u.id
          JOIN roles r ON r.id=m.role_id WHERE m.business_id=$1 AND m.status='active' AND u.is_active AND (r.slug='owner'
          OR EXISTS(SELECT FROM user_location_assignments WHERE user_id=u.id AND location_id=$2 AND business_id=$1))
          ORDER BY u.full_name`,[b,l]);
        const rules=await pool.query(`SELECT id,actor,kind,target,config,valid_until,last_result FROM store_rules
          WHERE business_id=$1 AND location_id=$2 AND disabled_at IS NULL AND valid_until>now() ORDER BY valid_until`,[b,l]);
        const {rows:[budget]}=await pool.query(`SELECT coalesce((SELECT ceiling FROM store_branch_limits WHERE business_id=$1 AND location_id=$2),50000) AS ceiling,
          coalesce(sum((w.terms->>'amount')::numeric),0) AS reserved FROM store_work w LEFT JOIN store_decisions d USING(id)
          WHERE w.business_id=$1 AND w.location_id=$2 AND d.id IS NULL AND w.kind IN ('collection','supplier','expense','spend','order')`,[b,l]);
        return res.json({data:{staff:staff.rows,rules:rules.rows,budget}});
      }
      const rows=await db.transaction(async tx=>{
        const pending=(await tx.execute(sql`SELECT r.event,r.work_id,r.instruction,r.accepted,r.expires_at,w.actor,w.kind,
          w.terms->>'label' AS label,w.terms->>'currency' AS currency,w.target,u.full_name AS name,r.counter_id,r.shift_id
          FROM store_reviews r JOIN store_work w ON r.work_id=w.id JOIN users u ON u.id=w.actor
          LEFT JOIN store_decisions d ON d.id=w.id WHERE w.business_id=${b} AND w.location_id=${l}
          AND w.generation=${storeIdentity()?.generation??0} AND d.id IS NULL AND r.expires_at>now()
          AND NOT EXISTS(SELECT FROM store_rule_stops s WHERE s.id::text=w.terms->'team'->>'rule')
          ORDER BY r.requested_at DESC LIMIT 100`)).rows;
        const visible=[];
        const checks=new Map<string,boolean>();
        for(const row of pending){
          const k=String(row.kind);
          if(row.actor!==actor && !checks.has(k))checks.set(k,await allowed(tx,b,l,actor,k,true));
          if(row.actor===actor || (row.accepted===null && checks.get(k)))visible.push({...row,mine:row.actor===actor});
        }
        return visible;
      });
      return res.json({data:{reviews:rows}});
    }
    if(!store && req.body?.action==="budget"){
      const input=z.strictObject({action:z.literal("budget"),ceiling:limit,confirm:z.literal(true)}).parse(req.body);
      await db.transaction(async tx=>{
        await tx.execute(sql`SELECT FROM pos_terminals WHERE business_id=${b} AND location_id=${l} AND is_sync_agent FOR UPDATE`);
        const open=await tx.execute(sql`SELECT FROM store_work w LEFT JOIN store_decisions d USING(id)
          WHERE w.business_id=${b} AND w.location_id=${l} AND d.id IS NULL
          AND w.kind IN ('collection','supplier','expense','spend','order')
          HAVING sum((w.terms->>'amount')::numeric)>${input.ceiling}`);
        ensure(!open.rowCount,"Reconcile outstanding allocations before lowering the ceiling.");
        await tx.execute(sql`INSERT INTO store_branch_limits(business_id,location_id,ceiling,updated_by)
          VALUES(${b},${l},${input.ceiling},${actor}) ON CONFLICT(business_id,location_id)
          DO UPDATE SET ceiling=excluded.ceiling,updated_by=excluded.updated_by,updated_at=now()`);
        await recordAuditInTx(tx,{businessId:b,locationId:l,actorUserId:actor,entityType:"location",entityId:l,
          action:"store.team_budget",metadata:{ceiling:input.ceiling}});
      });
      return res.json({data:input});
    }
    const body=z.strictObject({id:z.uuid(),action:z.enum(["stop","approve","decline"]),confirm:z.literal(true)}).parse(req.body);
    await db.transaction(async tx=>{
      if(!store){
        ensure(body.action==="stop" && (await tx.execute(sql`UPDATE store_rules SET disabled_at=now(),last_result='stopped'
          WHERE id=${body.id} AND business_id=${b} AND location_id=${l} AND disabled_at IS NULL`)).rowCount,"Check the rule.");
      }else{
        const row=(await tx.execute(sql`SELECT w.kind,w.actor FROM store_reviews r JOIN store_work w ON w.id=r.work_id
          WHERE r.event=${body.id} AND w.business_id=${b} AND w.location_id=${l} AND w.generation=${storeIdentity()?.generation??0}
          AND r.expires_at>now() AND r.accepted IS NULL AND NOT EXISTS(SELECT FROM store_decisions WHERE id=w.id)
          AND NOT EXISTS(SELECT FROM store_rule_stops s WHERE s.id::text=w.terms->'team'->>'rule')
          FOR UPDATE OF r`)).rows[0];
        if(!req.terminal?.terminalId || body.action==="stop" || !row || row.actor===actor ||
          !await allowed(tx,b,l,actor,String(row.kind),true))throw new ForbiddenError("A different authorized manager must review this request.");
        await tx.execute(sql`UPDATE store_reviews SET accepted=${body.action==="approve"},reviewer=${actor},reviewed_at=now()
          WHERE event=${body.id}`);
      }
      await recordAuditInTx(tx,{businessId:b,locationId:l,actorUserId:actor,entityType:"location",entityId:l,
        action:"store.team_"+body.action,metadata:{id:body.id}});
    });
    return res.json({data:{id:body.id,action:body.action}});
  }catch(error){return sendSafeError(res,error,"Verify the assignment and request.");}
}

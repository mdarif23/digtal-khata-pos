import {deliveryFailure} from "./deliveryPolicy.js";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Request, Response } from "express";
import { db, pool } from "../db/schema/index.js";
import { getBusinessId } from "../middleware/business.js";
import { getLocationId } from "../middleware/location.js";
import { callerHasPermission } from "../middleware/permissions.js";
import { getSyncAgent } from "../middleware/syncAuth.js";
import { recordAuditInTx,type Tx } from "../services/audit.js";
import { isApprovalRequired } from "../services/managerApproval.js";
import { checkWriter,useBudget } from "../store/fence.js";
import { storeIdentity } from "../store/runtime.js";
import { env } from "../config/env.js";
import { ConflictError } from "../utils/handleError.js";
import { sendSafeError } from "../utils/safeError.js";
import { publishRealtime } from "../modules/realtime/realtime.service.js";

const id=z.number().int().positive();
const money=z.number().positive().max(50000).refine(v=>Number(v.toFixed(2))===v);
const grant=z.strictObject({id:z.uuid(),business_id:id,location_id:id,generation:id,actor:id,
  corrections:z.boolean().default(false),currency:z.string().min(1),ceiling:z.coerce.number().pipe(money),valid_from:z.iso.datetime(),valid_until:z.iso.datetime()});
type Scope={businessId:number;locationId:number;generation:number};
const issue=z.strictObject({id:z.uuid(),ceiling:money,confirm:z.literal(true),corrections:z.boolean().default(false)});
const local=z.strictObject({origin:z.uuid(),event:z.uuid(),amount:money,confirm:z.literal(true),
  detail:z.strictObject({line:id,quantity:z.number().positive().max(100000).refine(n=>n===Number(n.toFixed(3)))}).nullish(),
  replacement:z.uuid().nullish(),
  reason:z.enum(["wrong_item","customer_request","damaged","released","void_duplicate","void_error"])});
const isVoid=(reason:string)=>reason==="void_duplicate"||reason==="void_error";
const outcome=local.omit({confirm:true}).extend({actor:id,grant:z.uuid(),shift:id,counter:id,
  digest:z.string().regex(/^[a-f0-9]{64}$/),at:z.iso.datetime()});
type Outcome=z.infer<typeof outcome>;
const releaseLimit = 20;
const releases = z.strictObject({
  releases: z.array(outcome.extend({
    reason: z.literal("released"),
    detail: z.null().optional(),
    replacement: z.null().optional(),
  })).min(1).max(releaseLimit),
});
function ensure(ok:unknown,message="Check the original receipt, operator and store assignment."):asserts ok {
  if(!ok) throw new ConflictError(message);
}

export async function installGrants(scope:Scope,input:unknown){
  for(const g of z.array(grant).parse(input)){
    ensure(g.business_id===scope.businessId && g.location_id===scope.locationId && g.generation===scope.generation);
    await pool.query(`INSERT INTO cash_authority(id,business_id,location_id,generation,actor,currency,ceiling,valid_from,valid_until,corrections)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING`,
      [g.id,g.business_id,g.location_id,g.generation,g.actor,g.currency,g.ceiling,g.valid_from,g.valid_until,g.corrections]);
    const check=await pool.query(`SELECT FROM cash_authority WHERE id=$1 AND business_id=$2 AND location_id=$3
      AND generation=$4 AND actor=$5 AND currency=$6 AND ceiling=$7 AND valid_from=$8 AND valid_until=$9 AND corrections=$10`,
      [g.id,g.business_id,g.location_id,g.generation,g.actor,g.currency,g.ceiling,g.valid_from,g.valid_until,g.corrections]);
    ensure(check.rowCount);
  }
}

export async function authorizeCash(req:Request,res:Response){
  const input=issue.safeParse(req.body);
  if(env.syncEnabled || !input.success) return res.status(400).json({message:"Confirm a limit up to 50,000 with at most two decimals."});
  const {id,ceiling,corrections}=input.data;
  if(corrections && !callerHasPermission(req,"sales.void"))return res.sendStatus(403);
  const b=getBusinessId(req),l=getLocationId(req),actor=req.user!.id;
  try{
    const data=await db.transaction(async tx=>{
      const server=(await tx.execute(sql`SELECT server_generation AS generation FROM pos_terminals
        WHERE business_id=${b} AND location_id=${l} AND is_sync_agent AND status='active' AND event_protocol
        AND (NOT ${corrections}::boolean OR device_info->>'workGeneration'=server_generation::text)
        AND credential_expires_at>clock_timestamp()+interval '8 hours' FOR UPDATE`)).rows[0];
      ensure(server?.generation,"Verify the active store server and renew its credentials first.");
      const prior=(await tx.execute(sql`SELECT * FROM cash_authority WHERE id=${id}`)).rows[0];
      if(prior){
        ensure(prior.business_id===b && prior.location_id===l && prior.actor===actor &&
          prior.generation===server.generation && Number(prior.ceiling)===ceiling && prior.corrections===corrections);
        return prior;
      }
      ensure(!await isApprovalRequired(b,"sale.refund",tx),"This store requires live approval for refunds.");
      if(corrections)ensure(!await isApprovalRequired(b,"sale.cancel",tx),"Live approval is required to cancel sales.");
      const created=(await tx.execute(sql`INSERT INTO cash_authority
        SELECT ${id}::uuid,b.id,${l}::int,${server.generation}::int,${actor}::int,b.currency,${ceiling}::numeric,
          date_trunc('milliseconds',now()),date_trunc('milliseconds',now())+interval '8 hours',${corrections}::boolean
        FROM businesses b LEFT JOIN pos_settings p ON p.business_id=b.id WHERE b.id=${b}
          AND coalesce((p.refund_policy->>'approvalAmount')::numeric,50001)>${ceiling}
          AND NOT EXISTS(SELECT FROM cash_authority WHERE business_id=${b} AND location_id=${l} AND valid_until>now())
          AND NOT EXISTS(SELECT FROM cash_holds h LEFT JOIN cash_outcomes o USING(origin)
            WHERE h.business_id=${b} AND h.location_id=${l} AND o.origin IS NULL)
        RETURNING *`)).rows[0];
      ensure(created,"Check refund limits or reconcile the existing store allowance first.");
      await recordAuditInTx(tx,{businessId:b,locationId:l,actorUserId:actor,action:"sale.cash_authority",
        entityType:"location",entityId:l,metadata:{id,ceiling,corrections,generation:server.generation,until:created.valid_until}});
      return created;
    });
    return res.json({data});
  }catch(error){return sendSafeError(res,error,"Could not grant store authority.");}
}

export async function cashStatus(req:Request,res:Response){
  const args=[getBusinessId(req),getLocationId(req),req.user!.id];
  const filter=z.uuid().optional().safeParse(req.query.origin);
  if(!filter.success) return res.status(400).json({message:"Enter the complete original sale UUID."});
  try {
    const active=await pool.query(`SELECT g.id,g.currency,g.ceiling,g.valid_until,g.corrections,
      g.ceiling-coalesce(sum(coalesce(o.payout,h.amount)) FILTER(WHERE o.reason<>'released'),0) AS remaining
      FROM cash_authority g LEFT JOIN cash_holds h ON h.grant_id=g.id LEFT JOIN cash_outcomes o USING(origin)
      WHERE g.business_id=$1 AND g.location_id=$2 AND g.actor=$3 AND now() BETWEEN g.valid_from AND g.valid_until
        AND ($4::int IS NULL OR g.generation=$4) GROUP BY g.id`,[...args,storeIdentity()?.generation??null]);
    const holds=await pool.query(`SELECT h.origin,h.counter_id,h.shift_id,h.amount,a.store_invoice,a.currency,
      o.reason,o.event_id,o.refund_id,o.void_sale,o.payout,o.detail,o.replacement,
      CASE WHEN g.corrections AND o.origin IS NULL THEN (SELECT jsonb_agg(jsonb_build_object('variant',x->'variant_id',
        'quantity',x->'quantity','total',x->'line_total') ORDER BY n)
        FROM jsonb_array_elements(a.facts->'lines') WITH ORDINALITY lines(x,n)) END AS lines,
      d.needs_review,d.confirmed_at,g.valid_until
      FROM cash_holds h JOIN cash_authority g ON g.id=h.grant_id JOIN accepted_receipts a
        ON a.business_id=h.business_id AND a.origin_uuid=h.origin
      LEFT JOIN cash_outcomes o USING(origin) LEFT JOIN cash_delivery d USING(origin)
      WHERE h.business_id=$1 AND h.location_id=$2 AND h.actor=$3
        AND ($4::uuid IS NULL OR h.origin=$4) AND ($4::uuid IS NOT NULL OR o.origin IS NULL OR o.recorded_at>now()-interval '1 day'
          OR (d.origin IS NOT NULL AND d.confirmed_at IS NULL))
      ORDER BY coalesce(d.needs_review,false) DESC,(o.origin IS NULL) DESC,
        (d.origin IS NOT NULL AND d.confirmed_at IS NULL) DESC,a.created_at DESC LIMIT 100`,
      [...args,filter.data??null]);
    return res.set("Cache-Control","no-store").json({data:{store:env.syncEnabled,grant:active.rows[0]??null,holds:holds.rows}});
  }catch(error){return sendSafeError(res,error,"Could not read store returns.");}
}

// Serialize on the whole allowance. Read spend and prior outcomes in subsequent
// statements so a waiter sees the preceding commit under READ COMMITTED.
async function post(tx:Tx,scope:Scope,actor:number,input:z.infer<typeof local>,terminal:number|null,remote?:Outcome){
  const {businessId:b,locationId:l,generation}=scope;
  const {origin,event,amount,reason,detail,replacement}=input;
  const voiding=isVoid(reason);
  ensure(!(detail&&replacement) && (!(detail||replacement) || (!voiding && reason!=="released")));
  const h=(await tx.execute(sql`SELECT h.*,g.ceiling,g.corrections,g.valid_from,g.valid_until FROM cash_holds h
    JOIN cash_authority g ON g.id=h.grant_id WHERE h.origin=${origin} AND h.business_id=${b} AND h.location_id=${l}
    AND h.actor=${actor} AND g.actor=h.actor AND g.business_id=h.business_id AND g.location_id=h.location_id
    AND g.generation=${generation} FOR UPDATE OF g`)).rows[0];
  ensure(h && (detail ? Number(h.amount)>amount : Number(h.amount)===amount)
    && (h.corrections || !(voiding || detail || replacement)) && (remote ? remote.digest===h.digest && remote.grant===h.grant_id &&
    remote.counter===h.counter_id && remote.shift===h.shift_id : terminal===h.counter_id));
  const prior=(await tx.execute(sql`SELECT * FROM cash_outcomes WHERE origin=${origin}`)).rows[0];
  if(prior){
    ensure(prior.event_id===event && prior.reason===reason && Number(prior.payout??h.amount)===amount &&
      prior.replacement===(replacement??null) && JSON.stringify(prior.detail)===JSON.stringify(detail??null) && (!remote || new Date(prior.recorded_at as string).toISOString()===remote.at),
      "Already processed. Check the return history before handling cash.");
    return {origin,event,amount,reason,refund:prior.refund_id,voidSale:prior.void_sale,replay:true};
  }
  const at=remote?.at ?? new Date().toISOString();
  let refund:number|null=null,voidSale:number|null=null;
  if(reason!=="released"){
    const valid=await tx.execute(sql`SELECT 1 FROM cash_authority g JOIN businesses b ON b.id=g.business_id
      WHERE g.id=${h.grant_id} AND b.currency=g.currency AND g.valid_from<=${at} AND g.valid_until>${at}
      AND ${at}::timestamptz<=clock_timestamp()+interval '2 minutes'
      AND g.ceiling>=${amount}::numeric+coalesce((SELECT sum(coalesce(o.payout,x.amount)) FROM cash_holds x
        JOIN cash_outcomes o USING(origin) WHERE x.grant_id=g.id AND o.reason<>'released'),0)
      AND EXISTS(SELECT FROM business_memberships m JOIN users u ON u.id=m.user_id JOIN roles r ON r.id=m.role_id
        WHERE m.business_id=b.id AND m.user_id=${actor} AND m.status='active' AND u.is_active AND
          (r.slug='owner' OR EXISTS(SELECT FROM permissions p JOIN role_permissions rp ON rp.permission_id=p.id
            WHERE p.key IN (${voiding?'sales.void':'sales.return'},'*') AND (rp.role_id=m.role_id OR rp.role_id IN
              (SELECT role_id FROM user_roles WHERE business_id=b.id AND user_id=m.user_id)))))`);
    ensure(valid.rowCount,"Check the remaining allowance, expiry, currency and refund permissions.");
    if(!remote){
      const session=(await tx.execute(sql`SELECT r.opening_cash,r.reopened_at FROM register_sessions r
        JOIN accepted_receipts a ON a.business_id=r.business_id AND a.shift_id=r.id
        WHERE r.business_id=${b} AND r.id=${h.shift_id} AND r.user_id=${actor} AND r.terminal_id=${terminal}
          AND r.status='open' AND a.origin_uuid=${origin} AND (r.reopened_at IS NULL OR a.created_at>r.reopened_at)
        FOR UPDATE OF r`)).rows[0];
      ensure(session,"Use the original open shift and counter.");
      const {computeExpectedCash}=await import("../modules/cashRegisters/cashRegisters.service.js");
      ensure(await computeExpectedCash(tx,Number(h.shift_id),Number(session.opening_cash),session.reopened_at ? new Date(session.reopened_at as string) : null)>=amount,
        "Insufficient recorded cash in this drawer.");
    }
    if(replacement){
      // An exchange links a separately paid replacement. Never create a
      // second sale or suggest that the operator charge the customer again.
      const match=await tx.execute(sql`SELECT 1 FROM cash_holds x JOIN sales s ON s.id=x.sale_id
        JOIN accepted_receipts a ON a.business_id=x.business_id AND a.origin_uuid=x.origin
        JOIN accepted_receipts parent ON parent.business_id=x.business_id AND parent.origin_uuid=${origin}
        WHERE x.origin=${replacement} AND x.grant_id=${h.grant_id} AND x.actor=${actor}
          AND x.shift_id=${h.shift_id} AND x.counter_id=${h.counter_id} AND x.amount=${amount}
          AND s.status='completed' AND a.store_invoice<>parent.store_invoice
          AND NOT EXISTS(SELECT FROM cash_outcomes WHERE origin=x.origin AND reason<>'released')
          AND NOT EXISTS(SELECT FROM sale_refunds WHERE sale_id=s.id)
          AND NOT EXISTS(SELECT FROM cash_outcomes WHERE replacement=x.origin) FOR UPDATE OF s`);
      ensure(match.rowCount,"Check the separate, paid replacement receipt for this shift.");
    }
    const {postHeldCashInTx,voidHeldCashInTx}=await import("../modules/sales/sales.service.js");
    if(reason==="void_duplicate"||reason==="void_error"){
      await voidHeldCashInTx(tx,b,l,generation,Number(h.sale_id),actor,origin,event,amount,Number(h.shift_id),terminal,at,reason);
      voidSale=Number(h.sale_id);
    }else{
      refund=await postHeldCashInTx(tx,b,l,Number(h.sale_id),actor,origin,event,reason,amount,Number(h.shift_id),
        terminal,at,Number(h.amount),detail??undefined);
    }
  }
  await tx.execute(sql`INSERT INTO cash_outcomes(origin,event_id,reason,recorded_at,refund_id,void_sale,payout,detail,replacement)
    VALUES(${origin},${event},${reason},${at},${refund},${voidSale},${reason==="released"?null:amount},
      ${detail?JSON.stringify(detail):null}::jsonb,${replacement??null})`);
  if(!remote) await tx.execute(sql`INSERT INTO cash_delivery(origin) VALUES(${origin})`);
  return {origin,event,amount,reason,refund,voidSale,replay:false};
}

// A held void is not final until the outer transaction records the outcome.
function notifyCommittedVoid(
  { businessId, locationId }: Pick<Scope, "businessId" | "locationId">,
  result: Awaited<ReturnType<typeof post>>,
) {
  if (!result.replay && result.voidSale != null) {
    publishRealtime(businessId, locationId, { kind: "stock.changed", locationId });
  }
}

export async function cashAction(req:Request,res:Response){
  const scope=storeIdentity(),terminal=req.terminal?.terminalId;
  const input=local.safeParse(req.body);
  if(!env.syncEnabled || !scope || !terminal || !input.success || scope.businessId!==getBusinessId(req) ||
      scope.locationId!==getLocationId(req) || req.path.replace(/\/$/,"").endsWith("/cash-void")!==isVoid(input.data.reason) || req.path.replace(/\/$/,"").endsWith("/cash-release")!==(input.data.reason==="released"))
    return res.status(400).json({message:"Confirm the exact amount at the original store station."});
  try{
    const data=await db.transaction(async tx=>{
      await useBudget(tx,scope.businessId,scope.locationId,undefined,[]);
      return post(tx,scope,req.user!.id,input.data,terminal);
    });
    notifyCommittedVoid(scope, data);
    return res.json({data});
  }catch(error){return sendSafeError(res,error,"Check return history before handling any cash.");}
}

export async function receiveCash(req:Request,res:Response){
  const a=getSyncAgent(req),input=outcome.safeParse(req.body);
  if(env.syncEnabled || !a.generation || !input.success) return res.status(400).json({message:"Invalid store outcome."});
  const generation=a.generation;
  try{
    const result=await db.transaction(async tx=>{
      await checkWriter(tx,a.businessId,a.locationId,{...a,events:true});
      return post(tx,{...a,generation},input.data.actor,{...input.data,confirm:true},null,input.data);
    });
    notifyCommittedVoid(a, result);
    return res.json(result);
  }catch(error){return sendSafeError(res,error,"Reconcile this return with its store receipt.");}
}

// Only surrender unused holds here. Refunds, exchanges and voids continue
// through the single-outcome endpoint with their own confirmation rules.
export async function receiveReleases(req:Request,res:Response){
  const agent = getSyncAgent(req);
  const { generation } = agent;
  const input = releases.safeParse(req.body);
  if (env.syncEnabled || !generation || !input.success)
    return res.status(400).json({message:"Invalid store releases."});
  const batch = input.data.releases;
  if (new Set(batch.map(r=>r.origin)).size !== batch.length ||
      new Set(batch.map(r=>r.event)).size !== batch.length)
    return res.status(400).json({message:"Duplicate store releases."});
  try {
    const results = await db.transaction(async tx => {
      await checkWriter(tx,agent.businessId,agent.locationId,{...agent,events:true});
      const replies = [];
      // Lock grants in a consistent order, including across overlapping retries.
      for (const item of batch.sort((a,b)=>a.grant.localeCompare(b.grant))) {
        replies.push(await post(tx,{...agent,generation},item.actor,{...item,confirm:true},null,item));
      }
      return replies;
    });
    return res.json({results});
  } catch (error) {
    return sendSafeError(res,error,"Reconcile unused holds with the original receipts.");
  }
}

const releaseReply = z.object({
  origin:z.uuid(), event:z.uuid(), amount:money, reason:z.literal("released"),
  refund:z.null(), voidSale:z.null(),
});

export function verifyReleaseReplies(batch:Outcome[], response:unknown) {
  const {results} = z.object({results:z.array(releaseReply).length(batch.length)}).parse(response);
  const expected = new Map(batch.map(item=>[item.origin,item]));
  for (const reply of results) {
    const item = expected.get(reply.origin);
    ensure(item && item.reason==="released" && item.event===reply.event && item.amount===reply.amount);
    expected.delete(reply.origin);
  }
  ensure(expected.size===0);
}

export async function sendCashOutcomes(scope:Scope,send:(body:Outcome)=>Promise<unknown>,
  sendReleases?:(body:{releases:Outcome[]})=>Promise<unknown>){
  const args=[scope.businessId,scope.locationId,scope.generation];
  // An expired or closed shift can surrender unused receipts. The unique
  // outcome key makes a concurrent return either win or roll back in full.
  await pool.query(`WITH released AS (
    INSERT INTO cash_outcomes(origin,event_id,reason,recorded_at)
    SELECT h.origin,gen_random_uuid(),'released',date_trunc('milliseconds',clock_timestamp())
    FROM cash_holds h JOIN cash_authority g ON g.id=h.grant_id LEFT JOIN cash_outcomes o USING(origin)
    JOIN register_sessions r ON r.id=h.shift_id AND r.business_id=h.business_id
    JOIN accepted_receipts a ON a.origin_uuid=h.origin AND a.business_id=h.business_id
    WHERE h.business_id=$1 AND h.location_id=$2 AND g.generation=$3 AND o.origin IS NULL
      AND (g.valid_until<=clock_timestamp() OR r.status<>'open' OR r.reopened_at>=a.created_at)
    ON CONFLICT(origin) DO NOTHING RETURNING origin)
    INSERT INTO cash_delivery(origin) SELECT origin FROM released`,args);
  const rows=await pool.query(`SELECT d.attempts,h.origin,o.event_id AS event,coalesce(o.payout,h.amount)::float AS amount,o.reason,o.detail,o.replacement,h.actor,
      h.grant_id AS grant,h.shift_id AS shift,h.counter_id AS counter,h.digest,o.recorded_at AS at
    FROM cash_delivery d JOIN cash_outcomes o USING(origin) JOIN cash_holds h USING(origin)
    JOIN cash_authority g ON g.id=h.grant_id JOIN receipt_status r ON r.business_id=h.business_id AND r.origin_uuid=h.origin
    WHERE h.business_id=$1 AND h.location_id=$2 AND g.generation=$3 AND r.digest=h.digest
      AND r.delivery_state='confirmed' AND (o.replacement IS NULL OR EXISTS(SELECT FROM receipt_status p
        WHERE p.business_id=h.business_id AND p.origin_uuid=o.replacement AND p.delivery_state='confirmed'))
      AND d.confirmed_at IS NULL AND NOT d.needs_review AND d.next_attempt<=now()
    ORDER BY (o.reason='released'),d.next_attempt,h.origin LIMIT 100`,args);
  // Prefer actual payouts. Drain closed-shift releases without starving the
  // shift report or other queues on slow connections.
  const started=performance.now();
  for(let i=0;i<rows.rows.length;i++){
    if(performance.now()-started>=4000)break;
    const {attempts,...row}=rows.rows[i];
    // The query orders all real payouts before the unused releases.
    if(sendReleases && row.reason==="released" && i+1<rows.rows.length){
      const batch = rows.rows.slice(i,i+releaseLimit).map(({attempts:_,...item})=>
        outcome.parse({...item,at:item.at.toISOString()}));
      const origins = batch.map(item=>item.origin);
      try {
        verifyReleaseReplies(batch,await sendReleases({releases:batch}));
        await pool.query(`UPDATE cash_delivery SET confirmed_at=now(),needs_review=false
          WHERE origin=ANY($1::uuid[]) AND confirmed_at IS NULL`,[origins]);
        i+=batch.length-1;
        continue;
      } catch(error) {
        const failure=deliveryFailure(error,attempts);
        if(!failure.review){
          // A lost or malformed response proves nothing. Replay the same IDs.
          await pool.query(`UPDATE cash_delivery SET attempts=attempts+1,
            next_attempt=now()+$2::double precision*interval '1 millisecond'
            WHERE origin=ANY($1::uuid[]) AND confirmed_at IS NULL`,[origins,failure.delay]);
          break;
        }
        // A rejected transaction cannot identify the bad member. Isolate
        // conflicts individually, including after a cloud version rollback.
        sendReleases=undefined;
      }
    }
    const body=outcome.parse({...row,at:row.at.toISOString()});
    try{
      const reply=z.object({origin:z.uuid(),event:z.uuid(),amount:money,reason:outcome.shape.reason,
        refund:id.nullable(),voidSale:id.nullish()}).parse(await send(body));
      ensure(reply.event===body.event && reply.origin===body.origin && reply.amount===body.amount &&
        reply.reason===body.reason && (reply.refund===null)===(body.reason==="released"||isVoid(body.reason)) &&
        (reply.voidSale!=null)===isVoid(body.reason));
      await pool.query(`UPDATE cash_delivery SET confirmed_at=now(),remote_refund=$2,remote_void=$3,needs_review=false
        WHERE origin=$1 AND confirmed_at IS NULL`,[body.origin,reply.refund,reply.voidSale??null]);
    }catch(error){
      const failure=deliveryFailure(error,attempts);
      await pool.query(`UPDATE cash_delivery SET attempts=attempts+1,
        next_attempt=now()+$3::double precision*interval '1 millisecond',
        needs_review=$2 WHERE origin=$1 AND confirmed_at IS NULL`,
        [body.origin,failure.review,failure.delay]);
      if(failure.stop) break;
    }
  }
}

export async function retryCash(req:Request,res:Response){
  const origin=z.uuid().safeParse(req.body?.origin);
  if(!env.syncEnabled || !origin.success) return res.sendStatus(400);
  try{
    const result=await pool.query(`UPDATE cash_delivery d SET needs_review=false,next_attempt=now(),attempts=0
      FROM cash_holds h WHERE h.origin=d.origin AND d.origin=$1 AND h.business_id=$2 AND h.location_id=$3
        AND h.actor=$4 AND d.needs_review AND d.confirmed_at IS NULL`,
      [origin.data,getBusinessId(req),getLocationId(req),req.user!.id]);
    return res.sendStatus(result.rowCount ? 202 : 409);
  }catch(error){return sendSafeError(res,error,"Check this return before retrying delivery.");}
}

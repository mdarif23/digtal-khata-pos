import type {Request,Response} from "express";
import {z} from "zod";
import {env} from "../config/env.js";
import {getBusinessId} from "../middleware/business.js";
import {getLocationId} from "../middleware/location.js";
import {getSyncAgent} from "../middleware/syncAuth.js";
import {storeIdentity} from "../store/runtime.js";
import {transaction} from "../store/enrollment.js";
import {sendSafeError} from "../utils/safeError.js";
import {ConflictError} from "../utils/handleError.js";
import {pool} from "../db/schema/index.js";

const positive=z.number().int().positive();
const intake=z.strictObject({
  id:z.uuid(),origin:z.uuid(),kind:z.enum(["refund","exchange","void","collection"]),
  reason:z.enum(["wrong_item","damaged","customer_request","payment_check"])
});
const resolution=z.strictObject({id:z.uuid(),outcome:z.enum(["linked","declined","duplicate"]),activity:z.uuid().nullable()})
  .refine(v=>(v.outcome==="linked")===(v.activity!==null));
const signoff=z.strictObject({close:z.uuid(),browsersChecked:z.literal(true),explanation:z.string().trim().max(250)});
const check=(ok:unknown)=>{
  if(!ok)throw new ConflictError("Check the original receipt, current branch and unresolved work.");
};

export async function openCase(req:Request,res:Response){
  const input=intake.safeParse(req.body),store=storeIdentity();
  if(!store||!input.success)return res.status(400).json({message:"Choose a store receipt and reason."});
  const {id,origin,kind,reason}=input.data;
  const b=getBusinessId(req),l=getLocationId(req),actor=req.user!.id;
  try{
    await transaction(async c=>{
      const args=[b,l,store.generation,origin,kind,reason,actor,id];
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[origin]);
      const previous=await c.query(`SELECT FROM store_cases WHERE business_id=$1 AND location_id=$2 AND generation=$3
        AND origin=$4 AND kind=$5 AND reason=$6 AND requester=$7 AND id=$8`,args);
      if(previous.rowCount)return;
      const result=await c.query(`INSERT INTO store_cases(business_id,location_id,generation,origin,kind,reason,requester,id,digest)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,a.digest FROM accepted_receipts a
        WHERE a.business_id=$1 AND a.location_id=$2 AND a.origin_uuid=$4
        AND NOT EXISTS(SELECT FROM store_cases s LEFT JOIN case_decisions d ON d.case_id=s.id
          WHERE s.business_id=$1 AND s.location_id=$2 AND s.origin=$4 AND d.case_id IS NULL)
        ON CONFLICT DO NOTHING`,args);
      check(result.rowCount);
    });
    return res.status(202).json({data:{id}});
  }catch(error){return sendSafeError(res,error,"Cannot open this case.");}
}

export async function decideCase(req:Request,res:Response){
  const input=resolution.safeParse(req.body);
  if(env.syncEnabled||!input.success)return res.status(400).json({message:"Review this case on the cloud."});
  const {id,outcome,activity}=input.data;
  const b=getBusinessId(req),l=getLocationId(req),actor=req.user!.id;
  try{
    await transaction(async c=>{
      const args=[b,l,id,actor,outcome,activity];
      if(activity)await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["case-link:"+b+":"+l]);
      // Only link an existing posting on this exact original. No monetary writes here.
      const inserted=await c.query(`INSERT INTO case_decisions(case_id,actor,outcome,activity)
        SELECT s.id,$4,$5,$6 FROM store_cases s WHERE s.business_id=$1 AND s.location_id=$2 AND s.id=$3
          AND ($6::uuid IS NULL OR EXISTS(SELECT FROM branch_activity a
            WHERE a.business_id=$1 AND a.location_id=$2 AND a.origin=s.origin AND a.kind=s.kind AND a.event_id=$6
            AND a.state IS DISTINCT FROM 'reversed'
            AND (a.kind<>'collection' OR EXISTS(SELECT FROM sale_payments p WHERE p.business_id=$1 AND p.id=a.ref AND p.sale_id=a.parent))
            AND NOT EXISTS(SELECT FROM case_decisions d JOIN branch_activity used ON used.event_id=d.activity
              WHERE used.business_id=$1 AND used.kind=a.kind AND used.ref=a.ref)))
        ON CONFLICT DO NOTHING`,args);
      if(!inserted.rowCount)check((await c.query(`SELECT FROM case_decisions d JOIN store_cases s ON s.id=d.case_id
        WHERE s.business_id=$1 AND s.location_id=$2 AND s.id=$3 AND d.actor=$4 AND d.outcome=$5
        AND d.activity IS NOT DISTINCT FROM $6::uuid`,args)).rowCount);
    });
    return res.json({data:{id,outcome}});
  }catch(error){return sendSafeError(res,error,"Cannot resolve this case.");}
}

export async function signShift(req:Request,res:Response){
  const input=signoff.safeParse(req.body),store=storeIdentity();
  if(!store||!input.success)return res.status(400).json({message:"Verify every browser and the cash count."});
  const {close,explanation}=input.data;
  const args=[getBusinessId(req),getLocationId(req),store.generation,close,req.user!.id,explanation];
  try{
    await transaction(async c=>{
      const result=await c.query(`INSERT INTO shift_signoffs(close_event,actor,explanation)
        SELECT h.event_id,$5,$6 FROM shift_history h
        WHERE h.business_id=$1 AND h.location_id=$2 AND h.generation=$3 AND h.event_id=$4
          AND h.category='session' AND h.evidence->>'status'='closed'
          AND ((h.evidence->>'difference')::numeric=0 OR length($6::text)>=8)
          AND NOT EXISTS(SELECT FROM shift_history e LEFT JOIN shift_delivery d USING(event_id)
            WHERE e.business_id=$1 AND e.location_id=$2 AND e.generation=$3 AND e.session_id=h.session_id
              AND (d.event_id IS NULL OR (e.category='session' AND e.sequence>h.sequence)))
          AND NOT EXISTS(SELECT FROM store_delivery WHERE confirmed_at IS NULL)
          AND NOT EXISTS(SELECT FROM cash_holds h LEFT JOIN cash_delivery d USING(origin)
            WHERE h.business_id=$1 AND h.location_id=$2 AND d.confirmed_at IS NULL)
          AND NOT EXISTS(SELECT FROM receipt_status WHERE business_id=$1 AND location_id=$2 AND delivery_state<>'confirmed')
          AND NOT EXISTS(SELECT FROM sync_outbox WHERE business_id=$1 AND location_id=$2 AND state<>'acknowledged')
          AND NOT EXISTS(SELECT FROM store_cases s LEFT JOIN case_decisions d ON d.case_id=s.id
            WHERE s.business_id=$1 AND s.location_id=$2 AND d.case_id IS NULL)
          AND NOT EXISTS(SELECT FROM drawer_requests r JOIN hardware_commands cmd ON cmd.id=r.command_id
            LEFT JOIN drawer_observations obs ON obs.command_id=cmd.id WHERE r.business_id=$1 AND r.location_id=$2
            AND r.shift_id=h.session_id AND cmd.status NOT IN ('completed','failed','expired') AND obs.command_id IS NULL)
        ON CONFLICT DO NOTHING`,args);
      if(!result.rowCount)check((await c.query(`SELECT FROM shift_signoffs s JOIN shift_history h ON h.event_id=s.close_event
        WHERE h.business_id=$1 AND h.location_id=$2 AND h.generation=$3 AND h.event_id=$4 AND s.actor=$5 AND s.explanation=$6`,args)).rowCount);
    });
    return res.json({data:{close}});
  }catch(error){return sendSafeError(res,error,"Check variance, delivery, cases and drawer status.");}
}

const batch=z.strictObject({generation:positive,
  cases:z.array(intake.extend({digest:z.string().regex(/^[a-f0-9]{64}$/),requester:positive,created_at:z.iso.datetime()})).max(30),
  signs:z.array(z.strictObject({close_event:z.uuid(),actor:positive,explanation:z.string().max(250),signed_at:z.iso.datetime()})).max(30)
});
const decision=z.strictObject({case_id:z.uuid(),actor:positive,outcome:z.enum(["linked","declined","duplicate"]),
  activity:z.uuid().nullable(),decided_at:z.iso.datetime()});
const reply=z.strictObject({received:z.array(z.uuid()).max(60),decisions:z.array(decision).max(30)});

export async function receiveReviews(req:Request,res:Response){
  const parsed=batch.safeParse(req.body);
  const {businessId:b,locationId:l,generation:g,terminalId}=getSyncAgent(req);
  if(!parsed.success||!g||parsed.data.generation!==g)return res.status(400).json({message:"Check case scope."});
  const {cases,signs}=parsed.data;
  try{
    const result=await transaction(async c=>{
      check((await c.query(`SELECT FROM pos_terminals WHERE business_id=$1 AND location_id=$2 AND server_generation=$3
        AND id=$4 AND is_sync_agent AND status='active' FOR SHARE`,[b,l,g,terminalId])).rowCount);
      for(const s of cases){
        const args=[b,l,g,s.id,s.origin,s.digest,s.kind,s.reason,s.requester,s.created_at];
        await c.query(`INSERT INTO store_cases(business_id,location_id,generation,id,origin,digest,kind,reason,requester,created_at)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10 FROM accepted_receipts
          WHERE business_id=$1 AND location_id=$2 AND origin_uuid=$5 AND digest=$6 ON CONFLICT DO NOTHING`,args);
        check((await c.query(`SELECT FROM store_cases WHERE business_id=$1 AND location_id=$2 AND generation=$3
          AND id=$4 AND origin=$5 AND digest=$6 AND kind=$7 AND reason=$8 AND requester=$9 AND created_at=$10`,args)).rowCount);
      }
      for(const s of signs){
        const args=[b,l,g,s.close_event,s.actor,s.explanation,s.signed_at];
        await c.query(`INSERT INTO shift_signoffs(close_event,actor,explanation,signed_at)
          SELECT $4,$5,$6,$7 FROM shift_history WHERE business_id=$1 AND location_id=$2 AND generation=$3 AND event_id=$4
          AND category='session' AND evidence->>'status'='closed'
          AND ((evidence->>'difference')::numeric=0 OR length(trim($6::text))>=8) ON CONFLICT DO NOTHING`,args);
        check((await c.query(`SELECT FROM shift_signoffs s JOIN shift_history h ON h.event_id=s.close_event
          WHERE h.business_id=$1 AND h.location_id=$2 AND h.generation=$3 AND h.event_id=$4
            AND s.actor=$5 AND s.explanation=$6 AND s.signed_at=$7`,args)).rowCount);
      }
      const ids=cases.map(s=>s.id);
      const decisions=(await c.query("SELECT * FROM case_decisions WHERE case_id=ANY($1::uuid[])",[ids])).rows;
      return {received:[...ids,...signs.map(s=>s.close_event)],decisions};
    });
    return res.json(result);
  }catch(error){return sendSafeError(res,error,"Check review history.");}
}

export async function sendReviews(scope:{businessId:number;locationId:number;generation:number},send:(data:unknown)=>Promise<unknown>){
  const args=[scope.businessId,scope.locationId,scope.generation];
  const cases=(await pool.query(`SELECT s.id,s.origin,s.digest,s.kind,s.reason,s.requester,s.created_at
    FROM store_cases s JOIN receipt_status r ON r.business_id=s.business_id AND r.location_id=s.location_id
      AND r.origin_uuid=s.origin AND r.digest=s.digest AND r.delivery_state='confirmed'
    LEFT JOIN case_decisions d ON d.case_id=s.id LEFT JOIN workday_delivery a ON a.item=s.id
    WHERE s.business_id=$1 AND s.location_id=$2 AND s.generation=$3 AND d.case_id IS NULL
    ORDER BY a.checked_at NULLS FIRST,s.created_at,s.id LIMIT 30`,args)).rows;
  const signs=(await pool.query(`SELECT s.* FROM shift_signoffs s JOIN shift_history h ON h.event_id=s.close_event
    LEFT JOIN workday_delivery a ON a.item=s.close_event WHERE h.business_id=$1 AND h.location_id=$2 AND h.generation=$3
    AND a.item IS NULL ORDER BY s.signed_at LIMIT 30`,args)).rows;
  if(!cases.length&&!signs.length)return;
  const data=batch.parse(JSON.parse(JSON.stringify({generation:scope.generation,cases,signs})));
  const ids=[...data.cases.map(s=>s.id),...data.signs.map(s=>s.close_event)];
  const result=reply.parse(await send(data));
  check(ids.length===result.received.length&&ids.every((id,i)=>result.received[i]===id));
  await transaction(async c=>{
    check((await c.query(`SELECT FROM store_runtime WHERE singleton AND profile='store' AND NOT recovery
      AND business_id=$1 AND location_id=$2 AND generation=$3 FOR SHARE`,args)).rowCount);
    for(const d of result.decisions){
      check(data.cases.some(s=>s.id===d.case_id));
      const values=[d.case_id,d.actor,d.outcome,d.activity,d.decided_at];
      await c.query(`INSERT INTO case_decisions(case_id,actor,outcome,activity,decided_at)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,values);
      check((await c.query(`SELECT FROM case_decisions WHERE case_id=$1 AND actor=$2 AND outcome=$3
        AND activity IS NOT DISTINCT FROM $4::uuid AND decided_at=$5`,values)).rowCount);
    }
    await c.query(`INSERT INTO workday_delivery(item) SELECT unnest($1::uuid[])
      ON CONFLICT(item) DO UPDATE SET checked_at=clock_timestamp()`,[ids]);
  });
}

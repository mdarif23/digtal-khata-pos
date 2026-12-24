import {storeCertificateExpiry} from "../store/endpoint.js";
import {statfs} from "node:fs/promises";
import {z} from "zod";
import {pool} from "../db/schema/index.js";
import {transaction} from "../store/enrollment.js";
import type {SyncAgentContext} from "../middleware/syncAuth.js";
import {ConflictError} from "../utils/handleError.js";

const positive=z.number().int().positive();
const shift=z.strictObject({
  event_id:z.uuid(),sequence:z.string().regex(/^[1-9]\d{0,18}$/),session_id:positive,register_id:positive,
  category:z.enum(["session","movement","approval"]),recorded_at:z.iso.datetime(),
  evidence:z.record(z.string(),z.unknown()),
});
const counter=z.strictObject({id:positive,
  version:z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/).nullish(),
  route:z.enum(["spooler","rawTcp","unassigned"]).nullish(),queue:z.enum(["listed","unknown","missing","unavailable","offline","paper_out","jammed","attention"]).nullish(),browser:z.iso.datetime().nullable(),bridge:z.iso.datetime().nullable(),paired:z.boolean()});
const summary=z.strictObject({
  build:z.string().regex(/^[a-zA-Z0-9._-]{1,40}$/).nullable().optional(),
  certificateExpires:z.iso.datetime().nullable().optional(),
  backupVerified:z.iso.datetime().nullable().optional(),
  protocol:z.literal(1),freeMiB:z.number().int().nonnegative().nullable(),pending:z.number().int().nonnegative(),
  disputed:z.number().int().nonnegative(),value:z.string().regex(/^-?\d+(\.\d+)?$/),
  oldest:z.iso.datetime().nullable(),push:z.iso.datetime().nullable(),pull:z.iso.datetime().nullable(),
  shifts:z.number().int().nonnegative(),counters:z.array(counter).max(200),
});
const ordinal=z.string().regex(/^(0|[1-9]\d{0,19})$/);
const position=z.strictObject({xid:ordinal,seq:ordinal});
const activity=z.strictObject({
  business_id:positive,location_id:positive,event_id:z.uuid(),xid:ordinal,seq:ordinal,
  kind:z.enum(["refund","void","exchange","collection","expense_payment","expense_void","receiving","supplier_return","transfer","discrepancy","stock"]),
  ref:positive,parent:positive.nullable(),origin:z.uuid().nullable(),state:z.string().max(100).nullable(),
  amount:z.string().nullable(),quantity:z.string().nullable(),variant:positive.nullable(),recorded_at:z.iso.datetime()
});
const page=z.array(activity).max(100);
export const workday=z.strictObject({generation:positive,cursor:position.optional(),events:z.array(shift).max(50),summary});
type Workday=z.infer<typeof workday>;

export async function snapshot(business:number,location:number,generation:number) {
  const {rows:[row]}=await pool.query(`SELECT count(*)::int+(SELECT count(*)::int FROM store_delivery d JOIN store_work w USING(id) WHERE w.business_id=$1 AND w.location_id=$2 AND d.confirmed_at IS NULL)+
      (SELECT count(*)::int FROM cash_delivery d JOIN cash_holds h USING(origin)
        WHERE h.business_id=$1 AND h.location_id=$2 AND d.confirmed_at IS NULL) AS pending,
    count(*) FILTER(WHERE o.state='needs_review')::int+(SELECT count(*)::int FROM store_delivery d JOIN store_work w USING(id) WHERE w.business_id=$1 AND w.location_id=$2 AND d.needs_review AND d.confirmed_at IS NULL)+
      (SELECT count(*)::int FROM cash_delivery d JOIN cash_holds h USING(origin)
        WHERE h.business_id=$1 AND h.location_id=$2 AND d.needs_review AND d.confirmed_at IS NULL) AS disputed,
    coalesce(sum((o.document->'payload'->>'total')::numeric),0)::text AS value,
    (SELECT updated_at FROM sync_state WHERE stream='backup_verified') AS "backupVerified",
    least(min((o.document->>'recordedAt')::timestamptz),
      (SELECT min(s.recorded_at) FROM store_delivery d JOIN store_work w USING(id) JOIN store_decisions s USING(id)
       WHERE w.business_id=$1 AND w.location_id=$2 AND d.confirmed_at IS NULL),
      (SELECT min(c.recorded_at) FROM cash_delivery d JOIN cash_holds h USING(origin) JOIN cash_outcomes c USING(origin)
       WHERE h.business_id=$1 AND h.location_id=$2 AND d.confirmed_at IS NULL)) AS oldest,
    (SELECT last_push_at FROM sync_state WHERE stream='push' AND last_error IS NULL) AS push,
    (SELECT last_pull_at FROM sync_state WHERE stream='stock' AND last_error IS NULL) AS pull,
    (SELECT count(*)::int FROM shift_history h LEFT JOIN shift_delivery d USING(event_id)
       WHERE h.business_id=$1 AND h.location_id=$2 AND d.event_id IS NULL) AS shifts
    FROM sync_outbox o WHERE o.business_id=$1 AND o.location_id=$2 AND o.state<>'acknowledged'`,[business,location]);
  const {rows:counters}=await pool.query(`SELECT id,
    CASE WHEN device_info->>'bridgeVersion' ~ '^[0-9]{1,5}[.][0-9]{1,5}[.][0-9]{1,5}$' THEN device_info->>'bridgeVersion' END AS version,
    CASE WHEN device_info->>'route' IN ('rawTcp','spooler','unassigned') THEN device_info->>'route' END AS route,
    CASE WHEN device_info->>'queue' IN ('listed','missing','unavailable','unknown','offline','paper_out','jammed','attention') THEN device_info->>'queue' END AS queue,
    device_info->>'bridgeContact' AS bridge,device_info->>'pcContact' AS browser,secret_hash IS NOT NULL AS paired
    FROM pos_terminals WHERE business_id=$1 AND location_id=$2 AND NOT is_sync_agent AND status='active' ORDER BY id LIMIT 200`,[business,location]);
  const {rows:events}=await pool.query(`SELECT h.event_id,h.sequence::text,h.session_id,h.register_id,h.category,h.recorded_at,
      CASE WHEN h.category='movement' AND h.evidence->>'reference_type' IN ('sale_refund','sale_cancel') THEN
        h.evidence || (SELECT jsonb_build_object('sale_uuid',x.origin,'return_event',o.event_id)
          FROM cash_holds x JOIN cash_outcomes o USING(origin) WHERE x.business_id=h.business_id
          AND x.shift_id=h.session_id AND (CASE WHEN h.evidence->>'reference_type'='sale_cancel' THEN o.void_sale ELSE o.refund_id END)=(h.evidence->>'reference_id')::int)
      ELSE h.evidence END AS evidence
    FROM shift_history h LEFT JOIN shift_delivery d USING(event_id)
    WHERE h.business_id=$1 AND h.location_id=$2 AND h.generation=$3 AND d.event_id IS NULL
      AND NOT EXISTS(SELECT FROM store_decisions s JOIN store_delivery v USING(id)
        WHERE s.shift_id=h.session_id AND v.confirmed_at IS NULL AND
          (h.evidence->>'reference_type'='store_work' OR h.evidence->>'status'='closed'))
      AND NOT EXISTS(SELECT FROM cash_holds x LEFT JOIN cash_delivery y USING(origin)
        WHERE x.business_id=h.business_id AND x.shift_id=h.session_id AND y.confirmed_at IS NULL
          AND (h.evidence->>'reference_type' IN ('sale_refund','sale_cancel') OR h.evidence->>'status'='closed'))
      AND (h.evidence->>'sale_uuid' IS NULL OR EXISTS(SELECT FROM receipt_status r WHERE r.business_id=$1
        AND r.location_id=$2 AND r.origin_uuid=(h.evidence->>'sale_uuid')::uuid AND r.delivery_state='confirmed'))
    ORDER BY h.sequence LIMIT 50`,[business,location,generation]);
  const {rows:[cursor]}=await pool.query(`SELECT xid::text AS xid,seq::text AS seq FROM branch_activity a
    WHERE business_id=$1 AND location_id=$2 ORDER BY a.xid DESC,a.seq DESC LIMIT 1`,[business,location]);
  const freeMiB=await statfs(process.cwd()).then(s=>Math.floor(s.bavail*s.bsize/1048576)).catch(()=>null);
  const release=process.env.EZPOS_RELEASE_VERSION;
  const build=release && /^[a-zA-Z0-9._-]{1,40}$/.test(release)?release:null;
  return workday.parse(JSON.parse(JSON.stringify({generation,cursor:cursor??{xid:'0',seq:'0'},events,summary:{protocol:1,build,certificateExpires:storeCertificateExpiry(),...row,counters,freeMiB}})));
}

// Replicate evidence only. Never call a payment, inventory or device service.
export async function ingest(agent:SyncAgentContext,input:Workday){
  const {businessId,locationId,generation}=agent;
  const scope=[businessId,locationId,generation];
  if(!generation || generation!==input.generation) throw new ConflictError("Verify store assignment.");
  return transaction(async c=>{
    const valid=await c.query(`SELECT FROM pos_terminals WHERE business_id=$1 AND location_id=$2 AND server_generation=$3
      AND id=$4 AND status='active' AND is_sync_agent FOR SHARE`,[...scope,agent.terminalId]);
    if(!valid.rowCount) throw new ConflictError("Store assignment changed.");
    for(const e of input.events){
      const ev=e.evidence;
      if((e.category!=="approval" && ev.business_id!==businessId) ||
          (e.category==="session" && (ev.id!==e.session_id || ev.register_id!==e.register_id)) ||
          (e.category==="movement" && (ev.session_id!==e.session_id || (ev.reference_type==="sale" && !ev.sale_uuid))))
        throw new ConflictError("Shift scope mismatch.");
      if(e.category==="movement" && (ev.reference_type==="sale_refund"||ev.reference_type==="sale_cancel")){
        const match=await c.query(`SELECT FROM cash_outcomes o JOIN cash_holds h USING(origin)
          JOIN cash_authority g ON g.id=h.grant_id WHERE h.business_id=$1 AND h.location_id=$2 AND g.generation=$3
            AND h.shift_id=$4 AND h.origin=$5 AND o.event_id=$6 AND (o.void_sale IS NOT NULL)=$9 AND o.reason<>'released'
            AND coalesce(o.payout,h.amount)=$7 AND h.actor=$8`,[...scope,e.session_id,ev.sale_uuid,ev.return_event,ev.amount,ev.user_id,ev.reference_type==="sale_cancel"]);
        if(ev.type!==(ev.reference_type==="sale_cancel"?"cash_out":"cash_refund") || !match.rowCount) throw new ConflictError("Reconcile the return before sending its movement.");
      }
      if(e.category==="movement" && ev.reference_type==="store_work"){
        const proof=await c.query(`SELECT FROM store_work w JOIN store_decisions d USING(id)
          WHERE w.business_id=$1 AND w.location_id=$2 AND w.generation=$3 AND d.shift_id=$4
            AND w.id=$5 AND d.event=$6 AND d.action='completed' AND w.actor=$7
            AND w.kind IN ('collection','supplier','expense','spend','order') AND coalesce(d.instruction->>'amount',w.terms->>'amount')::numeric=$8
            AND (CASE WHEN w.kind='collection' THEN 'cash_in' ELSE 'cash_out' END)=$9`,
          [...scope,e.session_id,ev.reference_no,ev.client_op_id,ev.user_id,ev.amount,ev.type]);
        if(!proof.rowCount)throw new ConflictError("Reconcile the original store payment first.");
      }
      const values=[...scope,e.event_id,e.sequence,e.session_id,e.register_id,e.category,e.recorded_at,ev];
      await c.query(`INSERT INTO shift_history(business_id,location_id,generation,event_id,sequence,session_id,register_id,category,recorded_at,evidence)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10 FROM registers WHERE business_id=$1 AND location_id=$2 AND id=$7
          AND ($10::jsonb->>'sale_uuid' IS NULL OR EXISTS(SELECT FROM accepted_receipts WHERE business_id=$1 AND location_id=$2
            AND origin_uuid=($10::jsonb->>'sale_uuid')::uuid AND shift_id=$6 AND register_id=$7))
        ON CONFLICT DO NOTHING`,values);
      const matched=await c.query(`SELECT FROM shift_history WHERE business_id=$1 AND location_id=$2 AND generation=$3 AND event_id=$4
        AND sequence=$5 AND session_id=$6 AND register_id=$7 AND category=$8 AND recorded_at=$9 AND evidence=$10`,values);
      if(!matched.rowCount) throw new ConflictError("Verify register, original sale and shift history.");
    }
    await c.query(`INSERT INTO store_health(business_id,location_id,generation,summary) VALUES($1,$2,$3,$4)
      ON CONFLICT(business_id,location_id) DO UPDATE SET generation=$3,summary=$4,sampled_at=now()
      WHERE store_health.summary IS DISTINCT FROM excluded.summary OR store_health.generation<>$3 OR store_health.sampled_at<now()-interval '45 seconds'`,
      [...scope,input.summary]);
    // A sequence alone can skip a concurrent transaction that commits late.
    // Only advance past transactions older than every open snapshot.
    const changes=input.cursor ? (await c.query(`SELECT * FROM branch_activity
      WHERE business_id=$1 AND location_id=$2 AND (xid,seq)>($3::numeric,$4::bigint)
      AND xid < pg_snapshot_xmin(pg_current_snapshot())::text::numeric
      ORDER BY xid,seq LIMIT 100`,[businessId,locationId,input.cursor.xid,input.cursor.seq])).rows : [];
    return {received:input.events.map(e=>e.event_id),changes};
  });
}
export async function reportWorkday(scope:{businessId:number;locationId:number;generation:number},
    send:(body:Workday)=>Promise<{received:string[];changes?:unknown}>){
  // Drain consecutive full pages after an outage, leaving time for the
  // other sync streams. Each page commits only after exact acknowledgement.
  const start=performance.now();
  for(let n=0;n<10;n++){
    const delivered=await reportPage(scope,send);
    if(delivered<50 || performance.now()-start>=5000)break;
  }
}

async function reportPage(scope:{businessId:number;locationId:number;generation:number},
    send:(body:Workday)=>Promise<{received:string[];changes?:unknown}>){
  const body=await snapshot(scope.businessId,scope.locationId,scope.generation);
  const {received,changes}=await send(body);
  if(!Array.isArray(received)||received.length!==body.events.length || body.events.some((e,i)=>received[i]!==e.event_id))
    throw new Error("Shift receipt mismatch");
  const rows=page.parse(changes);
  await transaction(async c=>{
    const valid=await c.query(`SELECT FROM store_runtime WHERE singleton AND profile='store'
      AND business_id=$1 AND location_id=$2 AND generation=$3 AND NOT recovery FOR SHARE`,
      [scope.businessId,scope.locationId,scope.generation]);
    if(!valid.rowCount)throw Error("Recheck the current store generation.");
    let prev=body.cursor!;
    for(const row of rows){
      if(row.business_id!==scope.businessId || row.location_id!==scope.locationId ||
         BigInt(row.xid)<BigInt(prev.xid) || (row.xid===prev.xid && BigInt(row.seq)<=BigInt(prev.seq)))
        throw Error("Unexpected cloud activity order or scope.");
      prev=row;
    }
    if(rows.length){
      const data=JSON.stringify(rows);
      await c.query(`INSERT INTO branch_activity SELECT * FROM jsonb_populate_recordset(NULL::branch_activity,$1)
        ON CONFLICT DO NOTHING`,[data]);
      const matched=await c.query(`SELECT a.event_id FROM branch_activity a
        JOIN jsonb_populate_recordset(NULL::branch_activity,$1) r ON a.event_id=r.event_id
        WHERE a IS NOT DISTINCT FROM r`,[data]);
      if(matched.rowCount!==rows.length)throw Error("Conflicting cloud activity. Preserve original evidence.");
    }
    if(received.length) await c.query("INSERT INTO shift_delivery(event_id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING",[received]);
  });
  return received.length;
}

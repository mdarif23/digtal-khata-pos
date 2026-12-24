import {authRequired,retryDelay} from "./deliveryPolicy.js";
export {retryDelay} from "./deliveryPolicy.js";
import { backlog } from "./backlog.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/schema/index.js";
import { env } from "../config/env.js";
import { transaction } from "../store/enrollment.js";
import type { StoreIdentity } from "../store/machine.js";
import { errorSchema, matches, receiptSchema, validateEvent, type StoreEvent, type Receipt } from "./protocol.js";

export type Assignment = Pick<StoreIdentity,"businessId"|"locationId"|"generation"|"terminalId">;
export interface Transport {
  lookup?(eventId:string):Promise<{data:unknown}>;
  activate():Promise<{data:{active:boolean;version:number}}>;
  send(events:StoreEvent[]):Promise<{data:{results:unknown[]}}>;
}
export const MAX_BYTES = 80 * 1024;
export const MAX_COUNT = 100;

export function batches(events:StoreEvent[]) {
  const groups:StoreEvent[][] = [];
  const oversized:StoreEvent[] = [];
  let group:StoreEvent[] = [];
  const overhead = Buffer.byteLength('{"events":[]}');
  let size = overhead;
  for (const event of events) {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes+overhead>MAX_BYTES) { oversized.push(event); continue; }
    if (group.length === MAX_COUNT || size+bytes+1>MAX_BYTES) {
      groups.push(group);
      group=[];
      size=overhead;
    }
    size+=bytes+(group.length ? 1 : 0);
    group.push(event);
  }
  if (group.length) groups.push(group);
  return {groups,oversized};
}

export function retryAfter(value:string|null,now=Date.now()) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Math.min(Number(value)*1000,86_400_000);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.min(86_400_000,Math.max(0,timestamp-now)) : 0;
}

// Only the holder of this claim can settle it. A late response from a
// timed-out sender has no effect on a replacement lease.
interface Claim { event:StoreEvent; localId:number; attempts:number; token:string }
export async function claimPage(a:Assignment):Promise<Claim[]> {
  const token = randomUUID();
  return transaction(async c=>{
    const {rows} = await c.query(`WITH page AS (
      SELECT o.event_id FROM sync_outbox o JOIN sync_delivery d ON d.singleton
      WHERE d.mode='events' AND (d.retry_at IS NULL OR d.retry_at<=now())
      AND o.business_id=$1 AND o.location_id=$2 AND o.generation=$3 AND o.next_attempt<=now()
      AND (o.state IN ('pending','waiting') OR (o.state='sending' AND o.lease_until<=now()))
      AND (o.kind<>'sale' OR (o.dependency IS NULL AND o.document->'payload'->>'customerUuid' IS NULL)
        OR EXISTS(SELECT FROM customers x JOIN sync_id_map m
          ON m.business_id=x.business_id AND m.kind='customer' AND m.local_id=x.id
          LEFT JOIN sync_outbox p ON p.event_id=o.dependency AND p.business_id=o.business_id
            AND p.location_id=o.location_id AND p.kind='customer' AND p.local_id=x.id AND p.entity_id=x.client_uuid
          WHERE x.business_id=o.business_id AND x.client_uuid::text=o.document->'payload'->>'customerUuid'
          AND (o.dependency IS NULL OR (p.state='acknowledged' AND p.receipt->>'eventId'=p.event_id::text
            AND p.receipt->>'kind'='customer' AND p.receipt->>'entityId'=p.entity_id::text
            AND p.receipt->>'digest'=p.document->>'digest' AND p.receipt->>'remoteId'=m.remote_id::text))))
      ORDER BY o.seq LIMIT $4 FOR UPDATE OF o SKIP LOCKED
    ) UPDATE sync_outbox o SET state='sending',lease_token=$5,lease_until=now()+interval '2 minutes',
      attempts=attempts+1 FROM page WHERE o.event_id=page.event_id
      RETURNING o.event_id,o.document,o.dependency,o.local_id,o.entity_id,o.kind,o.attempts,o.seq`,
      [a.businessId,a.locationId,a.generation,MAX_COUNT,token]);
    const claims:Claim[]=[];
    for(const row of rows.sort((x,y)=>Number(x.seq)-Number(y.seq))) {
      try {
        const event=validateEvent(row.document);
        if (event.eventId!==row.event_id || event.entityId!==row.entity_id || event.kind!==row.kind ||
          event.businessId!==a.businessId || event.locationId!==a.locationId || event.agentId!==a.terminalId ||
          (event.dependencies[0]??null)!==row.dependency || event.generation!==a.generation || event.sequence!==Number(row.seq)) throw new Error();
        claims.push({event,localId:row.local_id,token,attempts:row.attempts});
      } catch {
        await c.query(`UPDATE sync_outbox SET state='needs_review',lease_token=NULL,lease_until=NULL,
          last_error='Local event mismatch. Compare with the original record.' WHERE event_id=$1`,[row.event_id]);
      }
    }
    return claims;
  });
}

async function retain(c:PoolClient,claim:Claim,message:string,retry:boolean,minimum=0) {
  const state = retry ? "pending" : "needs_review";
  await c.query(`UPDATE sync_outbox SET state=$3,lease_until=NULL,lease_token=NULL,last_error=$4,
    next_attempt=now()+$5::double precision*interval '1 millisecond'
    WHERE event_id=$1 AND lease_token=$2 AND state='sending' AND lease_until>clock_timestamp()`,
    [claim.event.eventId,claim.token,state,message,retryDelay(claim.attempts,minimum)]);
}

async function acknowledge(c:PoolClient,claim:Claim,receipt:Receipt) {
  const {event:e,localId,token}=claim;
  const claimed = await c.query(`SELECT 1 FROM sync_outbox WHERE event_id=$1 AND lease_token=$2
    AND state='sending' AND lease_until>clock_timestamp() FOR UPDATE`,[e.eventId,token]);
  if (!claimed.rowCount) return false;
  const conflict = await c.query(`SELECT 1 FROM sync_id_map WHERE business_id=$1 AND kind=$2
    AND remote_id=$3 AND local_id<>$4`,[e.businessId,e.kind,receipt.remoteId,localId]);
  if (conflict.rowCount) {
    await retain(c,claim,"Cloud ID already belongs to another record. Check both records.",false);
    return false;
  }
  if (e.kind==="sale") {
    const sale = await c.query(`SELECT 1 FROM sales WHERE id=$1 AND business_id=$2 AND location_id=$3
      AND sync_uuid=$4 AND invoice_number=$5 FOR UPDATE`,[localId,e.businessId,e.locationId,e.entityId,e.reference]);
    if (!sale.rowCount) {
      await retain(c,claim,"Receipt no longer matches local sale. Verify the original invoice.",false);
      return false;
    }
  }
  const mapping = await c.query(`INSERT INTO sync_id_map(business_id,kind,local_id,remote_id)
    VALUES($1,$2,$3,$4) ON CONFLICT(business_id,kind,local_id) DO UPDATE SET remote_id=excluded.remote_id
    WHERE sync_id_map.remote_id=excluded.remote_id RETURNING remote_id`,[e.businessId,e.kind,localId,receipt.remoteId]);
  if (!mapping.rowCount) {
    await retain(c,claim,"Cloud ID conflicts with the recorded mapping. Check both records.",false);
    return false;
  }
  if (e.kind==="sale") {
    const sale = await c.query(`UPDATE sales SET synced_at=coalesce(synced_at,now()) WHERE id=$1
      AND business_id=$2 AND location_id=$3 AND sync_uuid=$4 AND invoice_number=$5`,
      [localId,e.businessId,e.locationId,e.entityId,e.reference]);
    if (!sale.rowCount) throw new Error("Receipt no longer matches local sale.");
  }
  await c.query(`UPDATE sync_outbox SET state='acknowledged',settled_at=now(),receipt=$2::jsonb,
    lease_until=NULL,lease_token=NULL,last_error=NULL WHERE event_id=$1`,[e.eventId,JSON.stringify(receipt)]);
  return true;
}

export async function settle(page:Claim[],results:unknown[]) {
  const index = new Map<string,unknown[]>();
  for(const result of results) {
    const id=(result as {eventId?:string}|null)?.eventId;
    if (typeof id==="string") index.set(id,[...(index.get(id)??[]),result]);
  }
  return transaction(async c=>{
    let count=0;
    for(const claim of page) {
      const list=index.get(claim.event.eventId);
      const raw=list?.length===1 ? list[0] : null;
      const receipt=receiptSchema.safeParse(raw);
      if(receipt.success && matches(receipt.data,claim.event)) {
        if(await acknowledge(c,claim,receipt.data)) count++;
        continue;
      }
      const rejected=errorSchema.safeParse(raw);
      if (rejected.success && rejected.data.digest===claim.event.digest) {
        await retain(c,claim,rejected.data.error,rejected.data.retry && claim.attempts<env.syncMaxAttempts);
      } else {
        await retain(c,claim,"Verification pending. Missing, duplicate or incomplete acknowledgement.",true);
      }
    }
    return count;
  });
}

async function returnClaims(claims:Claim[],message:string,retry:boolean,minimum=0) {
  await transaction(async c=>{
    if(minimum>0) await c.query(`UPDATE sync_delivery SET retry_at=now()+$1::double precision*interval '1 millisecond'`,[minimum]);
    for(const claim of claims) await retain(c,claim,message,retry,minimum);
  });
}

export const authPause="Verify store credentials and cloud compatibility before resuming.";
export async function pauseForAuth() {
  await pool.query("UPDATE sync_delivery SET mode='paused',reason=$1 WHERE mode<>'paused'",[authPause]);
}

// A timeout can follow a cloud commit. Only an explicit absence permits another
// POST. A malformed lookup is not evidence that the event was never applied.
async function verifyRetries(transport:Transport,page:Claim[]) {
  let accepted=0;
  if (!transport.lookup) return {accepted,ready:page};
  const ready=page.filter(c=>c.attempts===1);
  const retries=page.filter(c=>c.attempts>1);
  for (let i=0;i<retries.length;i+=8) {
    const batch=retries.slice(i,i+8);
    const results=await Promise.allSettled(batch.map(c=>transport.lookup!(c.event.eventId)));
    const failure=results.find(r=>r.status==="rejected" && authRequired(r.reason?.status))
      ?? results.find(r=>r.status==="rejected" && r.reason?.status===429);
    if (failure?.status==="rejected") {
      const auth=authRequired(failure.reason.status);
      if (auth) await pauseForAuth();
      await returnClaims([...ready,...retries.slice(i)],auth ? authPause : "Receipt lookup throttled.",true,
        auth ? 0 : failure.reason.retryMs || 60_000);
      if (auth) throw failure.reason;
      return {accepted,ready:[]};
    }
    for(const [j,result] of results.entries()) {
      const claim=batch[j]!;
      const data=result.status==="fulfilled" ? result.value?.data : undefined;
      if(data===null) ready.push(claim);
      else if(receiptSchema.safeParse(data).success) accepted+=await settle([claim],[data]);
      else await returnClaims([claim],"Verification pending. Unable to confirm the original event.",true);
    }
  }
  return {accepted,ready};
}

export async function deliver(transport:Transport,claimsToSend:Claim[]) {
  const verified=await verifyRetries(transport,claimsToSend);
  const page=verified.ready;
  const byId = new Map(page.map(c=>[c.event.eventId,c]));
  const {groups,oversized}=batches(page.map(c=>c.event));
  if(oversized.length) await returnClaims(oversized.map(e=>byId.get(e.eventId)!),"Event exceeds 80 KiB. Keep for review.",false);
  let accepted=verified.accepted;
  while(groups.length) {
    const part=groups.shift()!;
    const claims=part.map(e=>byId.get(e.eventId)!);
    try {
      const response=await transport.send(part);
      accepted+=await settle(claims,Array.isArray(response?.data?.results) ? response.data.results : []);
    } catch (error) {
      const cause=error as {status?:number;retryMs?:number};
      if(cause.status===413) {
        if(part.length===1) await returnClaims(claims,"Cloud size limit exceeded. Keep this record for review.",false);
        else {
          const cut=Math.ceil(part.length/2);
          groups.unshift(part.slice(0,cut),part.slice(cut));
        }
        continue;
      }
      const rest=groups.flat().map(e=>byId.get(e.eventId)!);
      if (authRequired(cause.status)) {
        await pauseForAuth();
        await returnClaims([...claims,...rest],authPause,true);
        throw error;
      }
      if (cause.status===429) {
        await returnClaims([...claims,...rest],"Cloud throttled uploads.",true,cause.retryMs || 60_000);
      } else if (cause.status && [400,404,405,410,415,422].includes(cause.status)) {
        await returnClaims(claims,"Cloud rejected this request. Check the original records.",false);
        continue;
      } else {
        await returnClaims(claims,"Verification pending. Upload interrupted.",true);
        await returnClaims(rest,"Waiting to retry upload.",true);
      }
      break;
    }
  }
  return accepted;
}

export async function deliveryGate(a:Assignment) {
  // The coverage check is a single consistent snapshot. Every customer
  // must either be mapped from the cloud or have a durable local event.
  const check=await pool.query(`SELECT d.*,
    EXISTS(SELECT FROM sales s WHERE s.business_id=$1 AND s.channel IN ('pos','offline') AND s.status='completed'
      AND NOT EXISTS(SELECT FROM sync_outbox o WHERE o.business_id=s.business_id AND o.kind='sale'
        AND o.local_id=s.id AND o.entity_id=s.sync_uuid AND o.location_id=s.location_id)) OR
    EXISTS(SELECT FROM customers c WHERE c.business_id=$1
      AND NOT EXISTS(SELECT FROM sync_outbox o WHERE o.business_id=c.business_id AND o.kind='customer'
        AND o.local_id=c.id AND o.entity_id=c.client_uuid)
      AND NOT EXISTS(SELECT FROM sync_id_map m WHERE m.business_id=c.business_id AND m.kind='customer' AND m.local_id=c.id)) OR
    EXISTS(SELECT FROM sync_outbox o WHERE o.business_id=$1 AND (o.location_id<>$2 OR
      (o.generation<>$3 AND o.state<>'acknowledged') OR
      (o.kind='sale' AND NOT EXISTS(SELECT FROM sales s WHERE s.id=o.local_id AND s.sync_uuid=o.entity_id AND s.business_id=$1)) OR
      (o.kind='customer' AND NOT EXISTS(SELECT FROM customers c WHERE c.id=o.local_id AND c.client_uuid=o.entity_id AND c.business_id=$1))))
    AS mismatch FROM sync_delivery d WHERE singleton`,[a.businessId,a.locationId,a.generation]);
  const row=check.rows[0];
  if (!row || row.mismatch || row.mode==="paused") {
    if(row?.mismatch) await pool.query("UPDATE sync_delivery SET mode='paused',reason='Coverage mismatch. Reconcile local records before resuming.'");
    return "paused";
  }
  if(env.eventSender==="shadow" || (row.migrated && env.eventSender!=="events")) {
    await pool.query("UPDATE sync_delivery SET mode='shadow' WHERE mode<>'paused'");
    return "shadow";
  }
  return row.mode==="events" ? "events" : "activate";
}

export async function pushEvents(transport:Transport,a:Assignment) {
  const mode=await deliveryGate(a);
  if(mode==="activate") {
    const result=await transport.activate();
    if(result?.data?.active!==true || result.data.version!==1) throw new Error("Cloud event cutover unavailable.");
    await pool.query("UPDATE sync_delivery SET mode='events',reason=NULL WHERE mode='shadow'");
  }
  let pushed=0, failed=0;
  if(mode==="activate" || mode==="events") {
    // A restored sale marker can be repaired from its own complete, durable receipt.
    const missing = await pool.query(`SELECT o.* FROM sync_outbox o JOIN sales s
      ON s.id=o.local_id AND s.business_id=o.business_id AND s.location_id=o.location_id
      AND s.sync_uuid=o.entity_id WHERE o.business_id=$1 AND o.location_id=$2 AND o.kind='sale'
      AND o.state='acknowledged' AND o.settled_at IS NOT NULL AND s.synced_at IS NULL`,
      [a.businessId,a.locationId]);
    for (const row of missing.rows) {
      let event: StoreEvent;
      try { event = validateEvent(row.document); } catch { continue; }
      const receipt = receiptSchema.safeParse(row.receipt);
      if (!receipt.success || !matches(receipt.data,event) || event.kind !== "sale" ||
          event.businessId !== a.businessId || event.locationId !== a.locationId ||
          event.generation !== row.generation || event.sequence !== Number(row.seq) ||
          event.entityId !== row.entity_id || event.eventId !== row.event_id) continue;
      await pool.query(`UPDATE sales SET synced_at=$1 WHERE id=$2 AND business_id=$3 AND location_id=$4
        AND sync_uuid=$5 AND invoice_number=$6 AND synced_at IS NULL`,
        [row.settled_at,row.local_id,a.businessId,a.locationId,event.entityId,event.reference]);
    }
    for(let i=0;i<10;i++) {
      const page=await claimPage(a);
      if(!page.length) break;
      const count=await deliver(transport,page);
      // Customer receipts make their dependents eligible, never paid or synced.
      const ids = page.filter(c=>c.event.kind==="sale").map(c=>c.event.eventId);
      if (ids.length) {
        const confirmed = await pool.query(`SELECT count(*)::int AS n FROM sync_outbox
          WHERE event_id=ANY($1::uuid[]) AND state='acknowledged'`, [ids]);
        pushed+=confirmed.rows[0].n;
      }
      failed+=page.length-count;
    }
  }
  const state = await backlog(pool, a.businessId, a.locationId);
  return {ok:!failed && !state.misplaced && !state.outstanding && mode!=="paused" && mode!=="shadow",
    pending:state.pending,pushed,failed,mode};
}

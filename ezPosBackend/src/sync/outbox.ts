import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/schema/index.js";
import { env } from "../config/env.js";
import { transaction } from "../store/enrollment.js";
import type { StoreIdentity } from "../store/machine.js";
import { errorSchema, matches, receiptSchema, validateEvent, type StoreEvent, type Receipt } from "./protocol.js";

export type Assignment = Pick<StoreIdentity,"businessId"|"locationId"|"generation"|"terminalId">;
export interface Transport {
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

export function retryDelay(attempt:number,minimum=0) {
  const bound = Math.min(600_000,1000*2**Math.min(attempt,10));
  return Math.max(minimum,Math.ceil(bound*(0.5+0.5*Math.random())));
}
export function retryAfter(value:string|null,now=Date.now()) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value)*1000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0,timestamp-now) : 0;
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
      AND (o.dependency IS NULL OR EXISTS(SELECT FROM sync_outbox p WHERE p.event_id=o.dependency AND p.state='acknowledged'))
      ORDER BY o.seq LIMIT $4 FOR UPDATE OF o SKIP LOCKED
    ) UPDATE sync_outbox o SET state='sending',lease_token=$5,lease_until=now()+interval '2 minutes',
      attempts=attempts+1 FROM page WHERE o.event_id=page.event_id
      RETURNING o.event_id,o.document,o.local_id,o.entity_id,o.kind,o.attempts,o.seq`,
      [a.businessId,a.locationId,a.generation,MAX_COUNT,token]);
    const claims:Claim[]=[];
    for(const row of rows.sort((x,y)=>Number(x.seq)-Number(y.seq))) {
      try {
        const event=validateEvent(row.document);
        if (event.eventId!==row.event_id || event.entityId!==row.entity_id || event.kind!==row.kind ||
          event.businessId!==a.businessId || event.locationId!==a.locationId || event.agentId!==a.terminalId ||
          event.generation!==a.generation || event.sequence!==Number(row.seq)) throw new Error();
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
  const state = retry && claim.attempts<env.syncMaxAttempts ? "pending" : "needs_review";
  await c.query(`UPDATE sync_outbox SET state=$3,lease_until=NULL,lease_token=NULL,last_error=$4,
    next_attempt=now()+$5::double precision*interval '1 millisecond'
    WHERE event_id=$1 AND lease_token=$2 AND state='sending'`,
    [claim.event.eventId,claim.token,state,message,retryDelay(claim.attempts,minimum)]);
}

async function acknowledge(c:PoolClient,claim:Claim,receipt:Receipt) {
  const {event:e,localId,token}=claim;
  const claimed = await c.query(`SELECT 1 FROM sync_outbox WHERE event_id=$1 AND lease_token=$2
    AND state='sending' AND lease_until>clock_timestamp() FOR UPDATE`,[e.eventId,token]);
  if (!claimed.rowCount) return false;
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
        await retain(c,claim,rejected.data.error,rejected.data.retry);
      } else {
        await retain(c,claim,"Missing, duplicate or incomplete acknowledgement. Retry the original ID.",true);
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

export async function deliver(transport:Transport,page:Claim[]) {
  const byId = new Map(page.map(c=>[c.event.eventId,c]));
  const {groups,oversized}=batches(page.map(c=>c.event));
  if(oversized.length) await returnClaims(oversized.map(e=>byId.get(e.eventId)!),"Event exceeds 80 KiB. Keep for review.",false);
  let accepted=0;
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
      const delay=cause.status===429 ? (cause.retryMs || 60_000) : retryDelay(claims[0]!.attempts);
      await returnClaims([...claims,...rest],"Transport interrupted. Retrying original events.",true,delay);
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
    await pool.query(`UPDATE sales s SET synced_at=o.settled_at FROM sync_outbox o WHERE o.business_id=$1
      AND o.kind='sale' AND o.state='acknowledged' AND s.id=o.local_id AND s.business_id=o.business_id
      AND s.sync_uuid=o.entity_id AND s.synced_at IS NULL AND o.receipt->>'digest'=o.document->>'digest'
      AND o.receipt->>'eventId'=o.event_id::text AND o.receipt->>'invoiceNumber' IS NOT NULL`,[a.businessId]);
    for(let i=0;i<10;i++) {
      const page=await claimPage(a);
      if(!page.length) break;
      const count=await deliver(transport,page);
      pushed+=count;
      failed+=page.length-count;
    }
  }
  const remaining=await pool.query("SELECT count(*)::int AS n FROM sync_outbox WHERE business_id=$1 AND state<>'acknowledged'",[a.businessId]);
  const pending=Number(remaining.rows[0].n);
  return {ok:!failed && mode!=="paused" && mode!=="shadow",pending,pushed,failed,mode};
}

import { sql } from "drizzle-orm";
import { db, pool } from "../db/schema/index.js";
import { customers } from "../db/schema/customers.js";
import type { SyncAgentContext } from "../middleware/syncAuth.js";
import { recordAuditInTx, type Tx } from "../services/audit.js";
import { checkWriter } from "../store/fence.js";
import { BadRequestError, ForbiddenError, ConflictError, NotFoundError } from "../utils/handleError.js";
import { sha256OfJson } from "../utils/canonicalJson.js";
import { createSalePayloadSchema } from "../modules/sales/schemas/sales.schema.js";
import { createSale } from "../modules/sales/sales.service.js";
import { matches, receiptSchema, validateEvent, type Receipt, type StoreEvent, type Rejection } from "./protocol.js";

class Review extends Error {}
class AlreadyApplied extends Error {
  constructor(readonly receipt:Receipt) { super("Already applied"); }
}

// The UPDATE serializes with checkWriter's FOR SHARE. Once this succeeds a
// pre-cutover process can no longer commit legacy /ops for this assignment.
export async function activateEvents(agent:SyncAgentContext) {
  if (!agent.generation) return false;
  const result = await pool.query(`UPDATE pos_terminals SET event_protocol=true
    WHERE id=$1 AND business_id=$2 AND location_id=$3 AND server_generation=$4
    AND status='active' AND is_sync_agent AND credential_expires_at>now() RETURNING id`,
    [agent.terminalId, agent.businessId, agent.locationId, agent.generation]);
  return result.rowCount === 1;
}

export async function lookupReceipt(agent:SyncAgentContext,eventId:string) {
  const {rows} = await pool.query(`SELECT receipt FROM sync_inbox WHERE business_id=$1
    AND location_id=$2 AND agent_id=$3 AND event_id=$4`,
    [agent.businessId,agent.locationId,agent.terminalId,eventId]);
  return rows[0] ? receiptSchema.parse(rows[0].receipt) : null;
}

async function lockEvent(tx:Tx, agent:SyncAgentContext, e:StoreEvent) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"event:"+e.businessId+":"+e.eventId},0))`);
  const current = await tx.execute(sql`SELECT receipt FROM sync_inbox WHERE business_id=${e.businessId}
    AND event_id=${e.eventId}`);
  if (current.rowCount) {
    const receipt = receiptSchema.parse(current.rows[0]!.receipt);
    if (!matches(receipt,e)) throw new Review("Event ID already used with different content. Compare both records.");
    throw new AlreadyApplied(receipt);
  }
  if (!agent.generation || agent.generation !== e.generation) throw new Review("Generation changed. Reconcile with the old store.");
  if (e.kind === "sale" && e.dependencies.length) {
    const dependency = await tx.execute(sql`SELECT 1 FROM sync_inbox WHERE business_id=${e.businessId}
      AND location_id=${e.locationId} AND agent_id=${e.agentId} AND kind='customer'
      AND entity_id=${e.payload.customerUuid} AND event_id=${e.dependencies[0]}`);
    if (!dependency.rowCount) throw new Review("Customer acknowledgement missing. Reconcile this customer first.");
  }
}

async function commitReceipt(tx:Tx,e:StoreEvent,remoteId:number,invoiceNumber:string|null) {
  const receipt:Receipt = {eventId:e.eventId, entityId:e.entityId, kind:e.kind, digest:e.digest,
    reference:e.reference, remoteId, invoiceNumber,
    ...(e.kind==="sale" && e.payload.accepted ? {factsDigest:e.payload.accepted.digest} : {})};
  await tx.execute(sql`INSERT INTO sync_inbox
    (business_id,location_id,agent_id,generation,event_id,entity_id,kind,digest,receipt)
    VALUES(${e.businessId},${e.locationId},${e.agentId},${e.generation},${e.eventId},${e.entityId},
      ${e.kind},${e.digest},${JSON.stringify(receipt)}::jsonb)`);
  await recordAuditInTx(tx,{businessId:e.businessId,actorUserId:e.userId,locationId:e.locationId,
    action:e.kind+".sync_applied",entityType:e.kind,entityId:remoteId,
    metadata:{eventId:e.eventId,reference:e.reference,terminalId:e.counterId,shiftId:e.shiftId,
      generation:e.generation,businessDate:e.businessDate,lookup:e.intent==="lookup"}});
  return receipt;
}

async function apply(agent:SyncAgentContext,e:StoreEvent):Promise<Receipt> {
  if (e.businessId!==agent.businessId || e.locationId!==agent.locationId || e.agentId!==agent.terminalId) {
    throw new Review("Event belongs to another store. Verify enrollment.");
  }
  const writer = {...agent, events:true};
  const start = async (tx:Tx) => {
    await checkWriter(tx,e.businessId,e.locationId,writer);
    await lockEvent(tx,agent,e);
  };
  if (e.kind==="customer") return db.transaction(async tx => {
    await start(tx);
    const existing = await tx.execute(sql`SELECT id,name,phone,email,address FROM customers
      WHERE business_id=${e.businessId} AND client_uuid=${e.entityId} FOR SHARE`);
    if (e.intent==="lookup") {
      const row = existing.rows[0];
      if (!row || !Object.entries(e.payload).every(([key,value])=>row[key]===value)) {
        throw new Review("Legacy customer has no exact cloud match. Review UUID and contact data.");
      }
      return commitReceipt(tx,e,Number(row.id),null);
    }
    if (existing.rowCount) throw new Review("Customer UUID already exists. Check the original event.");
    const [created] = await tx.insert(customers).values({...e.payload,businessId:e.businessId,
      clientUuid:e.entityId}).returning({id:customers.id});
    return commitReceipt(tx,e,created!.id,null);
  });

  // Resolve global IDs on the cloud. A LAN serial ID is never used as a cloud ID.
  const uuid = e.payload.customerUuid;
  const customer = uuid ? (await pool.query("SELECT id FROM customers WHERE business_id=$1 AND client_uuid=$2",
    [agent.businessId,uuid])).rows[0] : null;
  if (uuid && !customer) throw new Review("Missing cloud customer. Verify the UUID before replay.");
  const sale = createSalePayloadSchema.parse({...e.payload.sale,customerId:customer?.id ?? null});
  if (e.intent==="lookup") return db.transaction(async tx => {
    await start(tx);
    const result = await tx.execute(sql`SELECT id,invoice_number FROM sales WHERE business_id=${e.businessId}
      AND location_id=${e.locationId} AND channel='offline' AND idempotency_key=${sale.idempotencyKey}
      AND idempotency_payload_hash=${sha256OfJson(sale)} AND final_total=${e.payload.total}
      AND cashier_user_id IS NOT DISTINCT FROM ${e.userId}::int
      AND purchase_date=${sale.saleDate.toISOString()}::timestamptz AT TIME ZONE 'UTC' FOR SHARE`);
    if (!result.rowCount) throw new Review("No exact legacy cloud receipt. Compare original key, customer and totals.");
    return commitReceipt(tx,e,Number(result.rows[0]!.id),String(result.rows[0]!.invoice_number));
  });
  const accepted=e.payload.accepted;
  if (!accepted || !e.counterId || !e.userId) throw new Review("Missing accepted sale evidence. Check the original receipt before posting.");
  if (sale.payments.some(p=>p.method!=="cash")) throw new Review("Store uploads cannot charge a payment instrument.");
  let receipt:Receipt|undefined;
  await createSale(e.businessId,e.locationId,e.userId,sale,null,{
    channel:"offline", sourceSaleUuid:e.entityId, writer, replayCommissionAttribution:true,
    acceptedReplay:{accepted,origin:e.entityId,invoice:e.reference,counter:e.counterId,shift:e.shiftId,
      generation:e.generation,businessDay:e.businessDate,recordedAt:e.recordedAt},
    event:{
      lock:tx=>lockEvent(tx,agent,e),
      async commit(tx,created) {
        if (Number(created.finalTotal)!==e.payload.total) throw new Review("Receipt totals differ. Review prices and payments.");
        receipt = await commitReceipt(tx,e,created.id,created.invoiceNumber);
      },
    },
  });
  if (!receipt) throw new Review("Missing receipt. Reconcile this checkout.");
  return receipt;
}

export async function receiveEvent(agent:SyncAgentContext,input:unknown):Promise<Receipt|Rejection> {
  let e:StoreEvent;
  try { e = validateEvent(input); }
  catch (error) {
    const raw = input as Partial<StoreEvent>|null;
    return {eventId:String(raw?.eventId ?? ""),digest:String(raw?.digest ?? ""),retry:false,
      error:error instanceof Error ? error.message : "Check the event version and fields."};
  }
  try {
    // Fast path also works after an acknowledged customer was later edited.
    const existing = await lookupReceipt(agent,e.eventId);
    if (existing) {
      if (matches(existing,e)) return existing;
      throw new Review("Event ID already used with different content. Compare both records.");
    }
    return await apply(agent,e);
  } catch (error) {
    if (error instanceof AlreadyApplied) return error.receipt;
    const cause = error as {code?:string; cause?:{code?:string}; statusCode?:number};
    const code = cause?.cause?.code ?? cause?.code ?? "";
    const retry = !(error instanceof Review || error instanceof BadRequestError || error instanceof ForbiddenError ||
      error instanceof ConflictError || error instanceof NotFoundError) &&
      !code.startsWith("23") && !(Number(cause.statusCode)<500);
    return {eventId:e.eventId,digest:e.digest,retry,error:error instanceof Review || code==="RECEIPT_MISMATCH" ? (error as Error).message :
      retry ? "Cloud could not confirm the operation. Retry with the original event." :
        "Cloud rejected the operation. Check identity, stock and receipt details."};
  }
}

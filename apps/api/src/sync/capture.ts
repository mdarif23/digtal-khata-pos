import type { Accepted } from "./acceptedSale.js";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Tx } from "../services/audit.js";
import type { CreateSalePayload } from "../modules/sales/schemas/sales.schema.js";
import type { StoreIdentity } from "../store/machine.js";
import { storeIdentity } from "../store/runtime.js";
import { signEvent, validateEvent } from "./protocol.js";

type Source = Pick<StoreIdentity,"businessId"|"locationId"|"generation"|"terminalId">;
type Origin = {localId:number; entityId:string; kind:"sale"|"customer"; counterId:number|null;
  userId:number|null; shiftId:number|null; reference:string; recordedAt:Date; payload:unknown;
  dependency?:string|null; lookup?:boolean; problem?:string};

export async function capture(tx: Tx, origin: Source, input: Origin) {
  const {businessId,locationId,generation,terminalId} = origin;
  const {localId,entityId,kind,reference,recordedAt,counterId,userId,shiftId,payload} = input;
  const meta = await tx.execute(sql`SELECT nextval('sync_event_sequence')::text AS seq,
    to_char(${recordedAt.toISOString()}::timestamptz AT TIME ZONE b.timezone,'YYYY-MM-DD') AS day
    FROM businesses b WHERE b.id=${businessId}`);
  const sequence = Number(meta.rows[0]?.seq);
  const event = signEvent({ version:1, eventId:randomUUID(), entityId, kind, businessId, locationId,
    agentId:terminalId, generation, sequence, counterId, userId, shiftId, recordedAt,
    businessDate:meta.rows[0]?.day, reference, dependencies:input.dependency ? [input.dependency] : [],
    intent:input.lookup ? "lookup" : "create", payload });
  let problem = input.problem;
  try { validateEvent(event); }
  catch (e) { problem = e instanceof Error ? e.message : "Review this local record."; }
  const state = problem ? "needs_review" : input.dependency ? "waiting" : "pending";
  await tx.execute(sql`INSERT INTO sync_outbox
    (event_id,business_id,location_id,generation,kind,local_id,entity_id,seq,dependency,document,state,last_error)
    VALUES(${event.eventId},${businessId},${locationId},${generation},${kind},${localId},${entityId},
      ${sequence},${input.dependency ?? null},${JSON.stringify(event)}::jsonb,${state},${problem ?? null})`);
  return event.eventId;
}

export async function captureCustomer(tx:Tx, localId:number, userId:number|null, counterId:number|null, lookup=false) {
  const origin = storeIdentity();
  if (!origin) throw new Error("Store assignment unavailable.");
  const result = await tx.execute(sql`SELECT client_uuid,name,phone,email,address,created_at FROM customers
    WHERE business_id=${origin.businessId} AND id=${localId}`);
  const row = result.rows[0]!;
  return capture(tx,origin,{localId,userId,counterId,shiftId:null,kind:"customer",entityId:String(row.client_uuid),
    reference:String(row.client_uuid),recordedAt:row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),lookup,
    payload:{name:row.name,phone:row.phone,email:row.email,address:row.address}});
}

export async function captureSale(tx:Tx, localId:number, data:CreateSalePayload|null, lookup=false, accepted?:Accepted) {
  const origin = storeIdentity();
  if (!origin) throw new Error("Store assignment unavailable.");
  const result = await tx.execute(sql`SELECT s.sync_uuid,s.invoice_number,s.final_total,s.customer_id,
      s.terminal_id,s.cashier_user_id,s.purchase_date,c.client_uuid,o.event_id,m.remote_id,
      (SELECT r.session_id FROM register_transactions r WHERE r.business_id=s.business_id
       AND r.reference_type='sale' AND r.reference_id=s.id LIMIT 1) AS shift_id
    FROM sales s LEFT JOIN customers c ON c.id=s.customer_id AND c.business_id=s.business_id
    LEFT JOIN sync_outbox o ON o.business_id=s.business_id AND o.kind='customer' AND o.local_id=c.id
    LEFT JOIN sync_id_map m ON m.business_id=s.business_id AND m.kind='customer' AND m.local_id=c.id
    WHERE s.id=${localId} AND s.business_id=${origin.businessId} AND s.location_id=${origin.locationId}`);
  const row = result.rows[0];
  if (!row) throw new Error("Store sale assignment mismatch.");
  const sale = {...data, customerId:null, idempotencyKey:data?.idempotencyKey ?? "store-"+row.sync_uuid};
  if (accepted) {
    // Capture the resolved cashier/default split as well as explicit choices.
    // The cloud checks membership again before posting these shares.
    const shares=accepted.facts.commission;
    delete sale.salespersonUserId;
    delete sale.commissionSplit;
    if (shares?.length) sale.commissionSplit=shares.map(({userId,shareBps})=>({
      userId:Number(userId),shareBps:Number(shareBps),
    }));
    if (!accepted.facts.lines.some(line=>line.commission_user_id!=null)) {
      sale.items=sale.items!.map(({salespersonUserId: _ignored,...item})=>item);
    }
  }
  delete sale.approvalToken;
  delete sale.creditApprovalToken;
  delete sale.discountApprovalToken;
  delete sale.pricingApprovalToken;
  const unresolved = row.customer_id && (!row.client_uuid || (!row.event_id && !row.remote_id));
  return capture(tx,origin,{localId,kind:"sale",entityId:String(row.sync_uuid), reference:String(row.invoice_number),
    counterId:row.terminal_id as number|null, shiftId:row.shift_id as number|null, userId:row.cashier_user_id as number|null,
    dependency:row.event_id as string|null, recordedAt:data?.saleDate ?? new Date(String(row.purchase_date)),lookup,
    ...(unresolved ? {problem:"Check customer origin before uploading."}:{}),
    payload:{...(accepted ? {accepted} : {}),customerUuid:row.client_uuid ?? null, total:Number(row.final_total), sale}});
}

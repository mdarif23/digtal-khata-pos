import {allocationDeadline} from "../store/verificationWindow.js";
import {randomUUID} from "node:crypto";
import {sql} from "drizzle-orm";
import type {Request,Response} from "express";
import {z} from "zod";
import {env} from "../config/env.js";
import {db,pool} from "../db/schema/index.js";
import {getBusinessId} from "../middleware/business.js";
import {getLocationId} from "../middleware/location.js";
import {getSyncAgent} from "../middleware/syncAuth.js";
import {recordAuditInTx,type Tx} from "../services/audit.js";
import {isApprovalRequired} from "../services/managerApproval.js";
import {checkWriter,useBudget,type Writer} from "../store/fence.js";
import {storeIdentity} from "../store/runtime.js";
import {sha256OfJson} from "../utils/canonicalJson.js";
import {ConflictError} from "../utils/handleError.js";
import {sendSafeError} from "../utils/safeError.js";

import {computeSubscriptionState} from "../utils/subscription.js";
import {getEntitlements,planHasFeature} from "../services/entitlements.js";
import {plan,team,review,allowed,needsReview,reserveLimit,verifyTeam,prepareReview,exposure} from "./team.js";
import {allowance,instruction,openAllowance,options,postInstruction,validateInstruction} from "./allowances.js";

const id=z.number().int().positive();
const quantity=z.number().positive().max(50000).refine(v=>v===Number(v.toFixed(2)));
const kind=z.enum(["collection","expense","supplier","purchase","transfer","damage","spend","order","count","dispatch"]);
const issue=z.strictObject({id:z.uuid(),kind,target:id,amount:quantity,team:plan.optional(),shipment:z.enum(["in","out"]).optional(),flexible:z.literal(true).optional(),confirm:z.literal(true)});
const manifest=z.strictObject({direction:z.enum(["in","out"]),lines:z.array(z.strictObject({itemId:id,variant:id,quantity:id}))});
const termsSchema=z.strictObject({team:team.optional(),manifest:manifest.optional(),allowance:allowance.optional(),amount:quantity,label:z.string(),currency:z.string(),line:id.nullable(),
  variant:id.nullable(),cost:z.number().nonnegative().nullable(),price:z.number().nonnegative().nullable()});
const scopeSchema=z.strictObject({business_id:id,location_id:id,generation:id,actor:id});
const workSchema=scopeSchema.extend({id:z.uuid(),kind,target:id,terms:termsSchema,issued_at:z.iso.datetime(),expires_at:z.iso.datetime()});
const digest=z.string().regex(/^[0-9a-f]{64}$/);
const resultSchema=z.strictObject({review:review.optional(),id:z.uuid(),event:z.uuid(),action:z.enum(["completed","released"]),
  recorded_at:z.iso.datetime(),counter_id:id.nullable(),shift_id:id.nullable(),digest,instruction:instruction.optional()});
const executeSchema=z.strictObject({id:z.uuid(),event:z.uuid(),action:z.enum(["completed","released","retry"]),
  amount:quantity,digest,instruction:instruction.optional(),confirm:z.literal(true)});
export type Work=z.infer<typeof workSchema>;
export type Decision=z.infer<typeof resultSchema>;
type Scope={businessId:number;locationId:number;generation:number};
const cash=(op:string)=>["collection","expense","supplier","order","spend"].includes(op);
function check(ok:unknown,message="Check the assigned document, counter and store authority."):asserts ok{
  if(!ok)throw new ConflictError(message);
}
function unpack(row:Record<string,unknown>){
  const {digest,...fields}=JSON.parse(JSON.stringify(row));
  fields.issued_at=new Date(fields.issued_at).toISOString();
  fields.expires_at=new Date(fields.expires_at).toISOString();
  const job=workSchema.parse(fields);
  check(sha256OfJson(job)===digest,"Store work details changed. Reconcile before continuing.");
  return job;
}
async function save(tx:Tx,w:Work){
  await tx.execute(sql`INSERT INTO store_work(id,business_id,location_id,generation,actor,kind,target,terms,digest,issued_at,expires_at)
    VALUES(${w.id},${w.business_id},${w.location_id},${w.generation},${w.actor},${w.kind},${w.target},
      ${JSON.stringify(w.terms)}::jsonb,${sha256OfJson(w)},${w.issued_at},${w.expires_at}) ON CONFLICT DO NOTHING`);
  check((await tx.execute(sql`SELECT FROM store_work WHERE id=${w.id} AND digest=${sha256OfJson(w)}`)).rowCount);
}
export async function installWork(scope:Scope,rows:unknown){
  for(const row of z.array(z.record(z.string(),z.unknown())).parse(rows)){
    const work=unpack(row);
    check(work.generation===scope.generation && work.business_id===scope.businessId && work.location_id===scope.locationId);
    await db.transaction(tx=>save(tx,work));
  }
}

async function lockDocument(tx:Tx,b:number,l:number,request:z.infer<typeof issue>){
  const {target:t,kind:k,amount}=request;
  const where=sql`business_id=${b} AND location_id=${l} AND id=${t}`;
  let label="",line:number|null=null,variant:number|null=null,cost:number|null=null,price:number|null=null;
  if(k==="collection"){
    const r=(await tx.execute(sql`SELECT invoice_number,customer_id FROM sales WHERE ${where}
      AND customer_id IS NOT NULL AND status='completed' AND due_amount>=${amount} FOR UPDATE`)).rows[0];
    check(r,"Check the unpaid customer invoice and its balance.");
    label=String(r.invoice_number)+" / Customer #"+r.customer_id;
  }else if(k==="expense"){
    const r=(await tx.execute(sql`SELECT title FROM expenses WHERE ${where} AND deleted_at IS NULL
      AND amount-paid_amount>=${amount} FOR UPDATE`)).rows[0];
    check(r,"Check the approved expense and unpaid amount.");
    label=String(r.title);
  }else if(k==="supplier"||k==="purchase"){
    const r=(await tx.execute(sql`SELECT purchase_order_number,supplier_id,currency FROM purchases WHERE ${where}
      AND (currency IS NULL OR currency=(SELECT currency FROM businesses WHERE id=${b})) FOR UPDATE`)).rows[0];
    check(r,"Check the local-currency purchase and its assigned branch.");
    label=String(r.purchase_order_number)+" / Supplier #"+r.supplier_id;
    if(k==="purchase"){
      const lines=await tx.execute(sql`SELECT i.id,i.variant_id,i.unit_cost,v.selling_price,p.tracking_type,i.uom_conversion_id,
          i.quantity-i.received_quantity-coalesce(i.cancelled_quantity,0) AS remaining
        FROM purchase_items i JOIN product_variants v ON v.id=i.variant_id AND v.business_id=i.business_id
        JOIN products p ON p.id=v.product_id AND p.business_id=i.business_id
        WHERE i.business_id=${b} AND i.purchase_id=${t} FOR UPDATE OF i`);
      const item=lines.rows[0];
      check(lines.rowCount===1 && item?.tracking_type==="none" && !item.uom_conversion_id && Number(item.remaining)>=amount,
        "Select a single untracked purchase line in base units.");
      line=Number(item.id);variant=Number(item.variant_id);cost=Number(item.unit_cost);price=Number(item.selling_price);
    }
  }else if(k==="transfer" && request.shipment){
    const out=request.shipment==="out";
    const r=(await tx.execute(sql`SELECT transfer_number,reservation_expires_at FROM stock_transfers WHERE business_id=${b} AND id=${t}
      AND ${out?sql`from_location_id`:sql`to_location_id`}=${l} AND status NOT IN ('cancelled','received') FOR UPDATE`)).rows[0];
    check(r && (!out || !r.reservation_expires_at || new Date(r.reservation_expires_at as string).getTime()>Date.now()+8*3600000),
      "Verify the transfer branch, status and reservation expiry.");
    const rows=await tx.execute(sql`SELECT i.id,i.variant_id,
      ${out?sql`i.quantity_reserved`:sql`i.quantity_shipped-i.quantity_received`} AS units
      FROM stock_transfer_items i WHERE i.business_id=${b} AND i.transfer_id=${t} ORDER BY i.id FOR UPDATE`);
    if(out)check(!(await tx.execute(sql`SELECT FROM stock_transfer_items i JOIN product_variants v ON v.id=i.variant_id
      JOIN products p ON p.id=v.product_id WHERE i.transfer_id=${t} AND i.quantity_reserved>0 AND p.tracking_type<>'none'`)).rowCount,
      "Use the connected pick workflow for tracked shipments.");
    const lines=rows.rows.filter(x=>Number(x.units)>0).map(x=>({itemId:Number(x.id),variant:Number(x.variant_id),quantity:Number(x.units)}));
    check(lines.length>0 && lines.length<=50 && lines.every(x=>Number.isInteger(x.quantity)) && lines.reduce((n,x)=>n+x.quantity,0)===amount,
      "Verify all approved or shipped lines and enter their exact total in whole units.");
    const business=(await tx.execute(sql`SELECT currency FROM businesses WHERE id=${b}`)).rows[0]!;
    return termsSchema.parse({label:String(r.transfer_number),currency:business.currency,amount,line,variant,cost,price,
      manifest:{direction:request.shipment,lines}});
  }else if(k==="transfer"){
    const r=(await tx.execute(sql`SELECT transfer_number FROM stock_transfers WHERE business_id=${b}
      AND to_location_id=${l} AND id=${t} AND status='shipped' FOR UPDATE`)).rows[0];
    check(r,"Select an inbound shipped transfer.");
    const lines=await tx.execute(sql`SELECT i.id,i.variant_id,i.quantity_shipped-i.quantity_received AS remaining,p.tracking_type
      FROM stock_transfer_items i JOIN product_variants v ON v.id=i.variant_id JOIN products p ON p.id=v.product_id
      WHERE i.business_id=${b} AND i.transfer_id=${t} FOR UPDATE OF i`);
    const item=lines.rows[0];
    check(lines.rowCount===1 && item?.tracking_type==="none" && Number(item.remaining)===amount,
      "Receive the exact outstanding quantity of one untracked transfer line.");
    label=String(r.transfer_number);line=Number(item.id);variant=Number(item.variant_id);
  }else{
    const r=(await tx.execute(sql`SELECT p.name FROM product_variants v JOIN products p ON p.id=v.product_id
      JOIN store_budget g ON g.business_id=v.business_id AND g.variant_id=v.id AND g.location_id=${l}
      WHERE v.id=${t} AND v.business_id=${b} AND p.tracking_type='none' AND g.remaining>=${amount} FOR UPDATE OF g`)).rows[0];
    check(r,"Check the assigned untracked stock before reporting damage.");
    label=String(r.name);variant=t;
  }
  const business=(await tx.execute(sql`SELECT currency FROM businesses WHERE id=${b}`)).rows[0]!;
  return termsSchema.parse({label,currency:business.currency,amount,line,variant,cost,price});
}

// Use the existing domain services under the same PostgreSQL transaction as
// the acknowledgement. Only the branch records a physical register movement.
async function apply(tx:Tx,w:Work,at:string,writer:Writer|undefined,details?:Decision["instruction"]){
  const {actor,business_id:b,location_id:l,target,kind:k,id:key,terms:t}=w;
  const amount=t.amount;
  const day=String((await tx.execute(sql`SELECT to_char(${at}::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS day
    FROM businesses WHERE id=${b} AND currency=${t.currency}`)).rows[0]?.day??"");
  check(day,"Check business currency.");
  await tx.execute(sql`SELECT set_config('ezpos.work_id',${key},true)`);
  if(k==="collection"||k==="supplier"){
    const reused=await tx.execute(k==="collection"?
      sql`SELECT FROM sale_payments WHERE business_id=${b} AND idempotency_key=${key}`:
      sql`SELECT FROM purchase_payments WHERE business_id=${b} AND idempotency_key=${key}`);
    check(!reused.rowCount,"Payment reference already exists. Reconcile before posting.");
    const {recordCustomerPayment,recordSupplierPayment}=await import("../modules/dueManagement/dueManagement.service.js");
    if(k==="collection")return (await recordCustomerPayment(b,{saleId:target,amount,paymentMethod:"cash",paymentDate:day,
      idempotencyKey:key},actor,[l],tx)).paymentId;
    return (await recordSupplierPayment(b,{purchaseId:target,amount,method:"cash",paymentDate:day,idempotencyKey:key},actor,[l],tx)).paymentId;
  }
  if(k==="expense"){
    const {recordExpensePayment}=await import("../modules/expenses/expenses.service.js");
    const r=await recordExpensePayment(b,target,actor,true,{amount,payment_method:"Cash",payment_date:day,client_uuid:key},[l],tx);
    check(!r.duplicate);return r.payment.id;
  }
  if(k==="transfer"){
    const {receiveTransfer,shipTransfer}=await import("../modules/stockTransfers/stockTransfers.service.js");
    const items=t.manifest?.lines.map(({itemId,quantity})=>({itemId,quantity}))??[{itemId:t.line!,quantity:amount}];
    if(t.manifest?.direction==="out")await shipTransfer(b,actor,true,target,{requestId:key,items},tx);
    else await receiveTransfer(b,actor,true,target,{requestId:key,items},tx);
    return target;
  }
  if(k==="purchase"){
    const {createReceivePurchase}=await import("../modules/purchases/purchases.service.js");
    const {receiveItemsFormSchema}=await import("../modules/purchases/schemas/receiveItem.schema.js");
    const item=(await tx.execute(sql`SELECT v.selling_price,i.unit_cost FROM purchase_items i JOIN product_variants v
      ON i.variant_id=v.id AND i.business_id=v.business_id WHERE i.business_id=${b} AND i.purchase_id=${target}
      AND i.id=${t.line} AND v.id=${t.variant} FOR UPDATE OF i,v`)).rows[0];
    check(item && Number(item.selling_price)===t.price && Number(item.unit_cost)===t.cost,"Review changed purchase prices.");
    await createReceivePurchase(b,l,receiveItemsFormSchema.parse({purchaseId:target,paymentAmount:0,paymentMethod:"cash",
      idempotencyKey:key,items:[{itemId:t.line,trackingType:"none",receiveNow:amount,unitCost:t.cost,
        sellingPrice:t.price,batches:[],serialNumbers:[]}]}),actor,false,tx,day);
    return target;
  }
  const {adjustVariantStock}=await import("../modules/products/products.service.js");
  if(amount>0 && t.allowance?.tracking!=="serial")await useBudget(tx,b,l,writer,[{variantId:target,quantity:amount}]);
  await tx.execute(sql`SELECT set_config('ezpos.sale_uuid',${key},true)`);
  const stock=(await tx.execute(sql`SELECT quantity, reserved_quantity, browser_held_quantity(id) AS browser,
    pos_card_held_quantity(id)+stock_transfer_held_quantity(id) AS held FROM inventory_stock WHERE business_id=${b}
    AND location_id=${l} AND variant_id=${target} FOR UPDATE`)).rows[0];
  check(stock && Number(stock.quantity)-Number(stock.reserved_quantity)-Number(stock.browser)-Number(stock.held)+1e-8>=amount,
    "Stock is reserved. Reconcile browser, card and transfer holds before adjusting.");
  const adjusted=await adjustVariantStock(b,l,target,{newQuantity:Number((Number(stock.quantity)-amount).toFixed(3)),
    reason:amount>0?"damaged":"found",notes:"Store count "+key,
    ...(details?.type==="count"?{serialNumbers:details.serials,batchNumber:details.batch,
      ...(amount<0?{unitCost:t.allowance?.unitCost}:{})}:{})},actor,tx,day);
  check(Math.abs(adjusted.change+amount)<1e-8);
  check("movementId" in adjusted && adjusted.movementId);
  return Number(adjusted.movementId);
}

async function issueWork(tx:Tx,b:number,l:number,issuer:number,input:z.infer<typeof issue>,renew?:string){
  const actor=input.team?.employee??issuer;
  if(input.kind==="dispatch"||input.shipment==="out"){
    check(planHasFeature(await getEntitlements(b,tx),"multiLocation"),"Branch transfers require an active multi-location plan.");
  }
  check(!input.team || (input.flexible && !input.shipment),"Use a flexible allocation for team limits.");
  check(!input.shipment || (input.kind==="transfer" && !input.flexible));
  const server=(await tx.execute(sql`SELECT id,server_generation,device_info->>'allowanceGeneration' AS protocol,device_info->>'teamGeneration' AS team FROM pos_terminals WHERE business_id=${b} AND location_id=${l}
    AND is_sync_agent AND status='active' AND event_protocol AND device_info->>'workGeneration'=server_generation::text AND credential_expires_at>now()+interval '8 hours' FOR UPDATE`)).rows[0];
  check(server?.server_generation,"Connect the updated store server and verify its credentials first.");
  const generation=Number(server.server_generation);
  check(input.flexible?Number(server.protocol)===generation:!["spend","order","count","dispatch"].includes(input.kind),
    "Connect the updated store server before issuing a flexible allowance.");
  if(input.team||input.shipment)check(Number(server.team)===generation,"Connect the updated store server.");
  const existing=(await tx.execute(sql`SELECT * FROM store_work WHERE id=${input.id}`)).rows[0];
  if(existing){
    const work=unpack(existing);
    check(work.terms.manifest?.direction===input.shipment && Boolean(work.terms.team)===Boolean(input.team));
    if(input.team && work.terms.team){
      const {issuer:original,rule,previous,...config}=work.terms.team;
      check(original===issuer && sha256OfJson(config)===sha256OfJson(input.team));
    }
    check(work.actor===actor && work.business_id===b && work.location_id===l && work.generation===generation &&
      Boolean(work.terms.allowance)===Boolean(input.flexible) && work.kind===input.kind && work.target===input.target && work.terms.amount===input.amount);
    return work;
  }
  check(cash(input.kind)||Number.isInteger(input.amount),"Enter whole base units.");
  if(cash(input.kind))check(!await isApprovalRequired(b,"cash_movement",tx),"Cash movement requires live approval.");
  const terms=termsSchema.parse(input.flexible?
    await openAllowance(tx,b,l,input.kind,input.target,input.amount,!!input.team):await lockDocument(tx,b,l,input));
  if(input.team){
    check(terms.allowance);
    await reserveLimit(tx,b,l,input.kind,terms.allowance.day,input.team,input.amount);
    terms.team={...input.team,issuer,rule:renew??input.id};
  }
  const conflicts=await tx.execute(sql`SELECT FROM store_work w LEFT JOIN store_decisions d USING(id)
    WHERE w.business_id=${b} AND w.location_id=${l} AND d.id IS NULL AND w.target=${input.target}
      AND (w.kind=${input.kind} OR (w.kind IN ('count','damage') AND ${input.kind} IN ('count','damage')) OR (w.kind IN ('supplier','purchase') AND ${input.kind} IN ('supplier','purchase')))`);
  check(!conflicts.rowCount,"Reconcile the existing document first.");
  const exposure=(await tx.execute(sql`SELECT count(*) AS n,coalesce(sum((terms->>'amount')::numeric)
      FILTER(WHERE kind IN ('collection','expense','supplier','spend','order')),0) AS cash FROM store_work w
    LEFT JOIN store_decisions d USING(id) WHERE w.business_id=${b} AND w.location_id=${l} AND d.id IS NULL`)).rows[0]!;
  const branch=(await tx.execute(sql`SELECT ceiling FROM store_branch_limits WHERE business_id=${b} AND location_id=${l} FOR SHARE`)).rows[0];
  check(Number(exposure.n)<50 && (!cash(input.kind)||Math.round(Number(exposure.cash)*100)+Math.round(input.amount*100)<=Math.round(Number(branch?.ceiling??50000)*100)),"Reconcile outstanding store work first.");
  const now=Date.now();
  let end=now+8*3600000;
  if(terms.allowance){
    const next=(await tx.execute(sql`SELECT ((${terms.allowance.day}::date+1)::timestamp AT TIME ZONE timezone) AS midnight
      FROM businesses WHERE id=${b}`)).rows[0]!.midnight;
    end=allocationDeadline(now,new Date(next as string).getTime());
    if(renew){
      const rule=(await tx.execute(sql`SELECT valid_until FROM store_rules WHERE id=${renew}`)).rows[0]!;
      end=allocationDeadline(now,end,new Date(rule.valid_until as string).getTime());
    }
    check(end>now,"Business date changed. Refresh before allocating.");
  }
  const work:Work={id:input.id,business_id:b,location_id:l,actor,generation,kind:input.kind,target:input.target,
    terms,issued_at:new Date(now).toISOString(),expires_at:new Date(end).toISOString()};
  // Validate the actual domain policy, balances, approvals and posting rules.
  // The savepoint is always rolled back, including its journals and audit rows.
  if(!input.flexible || input.kind==="collection" || input.kind==="supplier"){
    const preview=new Error("rollback store work preview");
    try{
      await tx.transaction(async sp=>{
        await apply(sp,work,work.issued_at,{terminalId:Number(server.id),generation,events:true});
        throw preview;
      });
    }catch(error){if(error!==preview)throw error;}
  }
  if(input.team && !renew){
    const until=input.team.renewDays?new Date(now+input.team.renewDays*86400000).toISOString():work.expires_at;
    await tx.execute(sql`INSERT INTO store_rules(id,business_id,location_id,generation,issuer,actor,kind,target,config,next_check,valid_until)
      VALUES(${work.id},${b},${l},${generation},${issuer},${actor},${input.kind},${input.target},
        ${JSON.stringify(input)}::jsonb,${work.expires_at},${until})`);
  }
  await save(tx,work);
  await recordAuditInTx(tx,{businessId:b,actorUserId:issuer,locationId:l,action:"store.work_granted",
    entityType:"location",entityId:l,metadata:{id:work.id,assigned:actor,rule:terms.team?.rule,target:work.target,kind:work.kind,amount:terms.amount}});
  return work;
}

async function commit(tx:Tx,w:Work,d:Decision,writer?:Writer){
  const {business_id:b,location_id:l,actor,kind:k}=w;
  const i=d.instruction;
  check(Boolean(i)===(Boolean(w.terms.allowance) && d.action==="completed"));
  const amount=i?("amount" in i?i.amount:i.type==="count"?i.expected-i.observed:i.quantity):w.terms.amount;
  const actual={...w,terms:{...w.terms,amount}};
  check(!d.review || (d.action==="completed" && w.terms.team));
  check(d.digest===sha256OfJson(w) && d.id===w.id);
  const prior=(await tx.execute(sql`SELECT * FROM store_decisions WHERE id=${w.id}`)).rows[0];
  if(prior){
    const proof=sha256OfJson(d);
    check(prior.event===d.event && prior.action===d.action && (writer?prior.proof===proof:prior.counter_id===d.counter_id && sha256OfJson(prior.instruction)===sha256OfJson(i??null)),
      "Already recorded. Verify history before handling cash or stock.");
    return {id:w.id,event:d.event,action:d.action,proof:prior.proof,posting:prior.posting_id,replay:true};
  }
  if(!writer && !(i && needsReview(w,i))){
    check(!(await tx.execute(sql`SELECT FROM store_reviews WHERE event=${d.event}`)).rowCount,
      "This event already refers to a review. Start a new transaction.");
  }
  let posting:number|null=null;
  if(d.action==="completed"){
    check(d.shift_id && d.counter_id && d.recorded_at>=w.issued_at && d.recorded_at<w.expires_at &&
      Date.parse(d.recorded_at)<=Date.now()+120000,"Verify the allowance, expiry and original counter.");
    const current=await tx.execute(sql`SELECT FROM business_memberships m JOIN roles r ON r.id=m.role_id
      JOIN users u ON u.id=m.user_id JOIN businesses b ON b.id=m.business_id WHERE m.user_id=${actor}
      AND b.id=${b} AND b.currency=${w.terms.currency} AND m.status='active' AND u.is_active AND (r.slug='owner' OR ${!!w.terms.team})
      FOR SHARE OF m,u`);
    check(current.rowCount,"Owner access or currency changed. Reconcile the document.");
    if(cash(k))check(!await isApprovalRequired(b,"cash_movement",tx),"Live approval required.");
    if(k==="dispatch"||w.terms.manifest?.direction==="out"){
      check(planHasFeature(await getEntitlements(b,tx),"multiLocation"),"Check branch transfer access.");
    }
    if(i)await validateInstruction(tx,w,i,d.recorded_at,Boolean(writer));
    if(!writer && i && needsReview(w,i)){
      const active=await tx.execute(sql`SELECT FROM register_sessions WHERE id=${d.shift_id} AND user_id=${actor}
        AND business_id=${b} AND terminal_id=${d.counter_id} AND status='open' FOR SHARE`);
      check(active.rowCount && await allowed(tx,b,l,actor,k) && w.terms.team);
      check(exposure(i)<=w.terms.team.each,"Transaction limit exceeded.");
      check(!(await tx.execute(sql`SELECT FROM store_rule_stops WHERE id=${w.terms.team.rule}`)).rowCount);
      if(!await prepareReview(tx,w,d))return {id:w.id,event:d.event,action:"pending",replay:false};
    }
    await verifyTeam(tx,w,d,Boolean(writer));
    if(writer){
      if(i && ["spend","order","dispatch"].includes(i.type))posting=await postInstruction(tx,w,i,d.recorded_at);
      else if(i?.type==="count" && amount===0)posting=w.target;
      else posting=await apply(tx,actual,d.recorded_at,writer,i);
    }else{
      const shift=(await tx.execute(sql`SELECT opening_cash,reopened_at FROM register_sessions
        WHERE business_id=${b} AND id=${d.shift_id} AND user_id=${actor} AND status='open'
        AND terminal_id=${d.counter_id} FOR UPDATE`)).rows[0];
      check(shift,"Use the original open drawer and paired counter.");
      if(cash(k) && amount>0){
        const {computeExpectedCash}=await import("../modules/cashRegisters/cashRegisters.service.js");
        if(k!=="collection")check(await computeExpectedCash(tx,d.shift_id,Number(shift.opening_cash),
          shift.reopened_at?new Date(shift.reopened_at as string):null)>=amount,"Insufficient recorded cash.");
        const movement=await tx.execute(sql`INSERT INTO register_transactions
          (business_id,session_id,user_id,type,amount,reference_type,reference_no,client_op_id,note)
          VALUES(${b},${d.shift_id},${actor},${k==="collection"?"cash_in":"cash_out"},${amount},
            'store_work',${w.id},${d.event},${"Store "+k+" #"+w.target}) RETURNING id`);
        posting=Number(movement.rows[0]!.id);
      }else if(k==="damage" || (k==="count" && amount>0 && w.terms.allowance?.tracking!=="serial"))posting=await apply(tx,actual,d.recorded_at,undefined,i);
      // Purchase and transfer receipts represent physical custody. They
      // never authorize sales until a cloud-confirmed assignment arrives.
    }
  }
  const proof=sha256OfJson(d);
  await tx.execute(sql`INSERT INTO store_decisions(id,event,action,recorded_at,counter_id,shift_id,posting_id,proof,instruction,review)
    VALUES(${w.id},${d.event},${d.action},${d.recorded_at},${d.counter_id},${d.shift_id},${posting},${proof},${i?JSON.stringify(i):null}::jsonb,${d.review?JSON.stringify(d.review):null}::jsonb)`);
  // Transfer the unspent reservation atomically. The parent must reach the
  // cloud before the agent can submit a payment against its successor.
  if(w.terms.team?.repeat && w.terms.allowance && i && (i.type==="collection"||i.type==="supplier")){
    const remaining=Number((w.terms.amount-i.amount).toFixed(2));
    if(remaining>0){
      check(d.event!==w.id);
      await save(tx,{...w,id:d.event,terms:{...w.terms,amount:remaining,team:{...w.terms.team,previous:w.id},
        allowance:{...w.terms.allowance,balance:Number((w.terms.allowance.balance-i.amount).toFixed(2))}}});
    }
  }
  if(!writer)await tx.execute(sql`INSERT INTO store_delivery(id) VALUES(${w.id})`);
  await recordAuditInTx(tx,{businessId:b,actorUserId:actor,locationId:l,action:"store.work_"+d.action,
    entityType:"location",entityId:l,metadata:{event:d.event,id:w.id,target:w.target,kind:k,amount,posting,
      counter:d.counter_id,shift:d.shift_id,reviewer:d.review?.reviewer,remote:Boolean(writer)}});
  return {id:w.id,event:d.event,action:d.action,proof,posting,replay:false};
}

async function locked(tx:Tx,scope:Scope,key:string){
  const row=(await tx.execute(sql`SELECT * FROM store_work WHERE id=${key} AND business_id=${scope.businessId}
    AND location_id=${scope.locationId} AND generation=${scope.generation} FOR UPDATE`)).rows[0];
  check(row);return unpack(row);
}
export async function workAction(req:Request,res:Response){
  if(!env.syncEnabled && req.membership?.roleSlug!=="owner")return res.sendStatus(403);
  const b=getBusinessId(req),l=getLocationId(req),actor=req.user!.id;
  try{
    if(!env.syncEnabled){
      const request=issue.safeParse(req.body);
      if(!request.success)return res.status(400).json({message:"Check the document ID and exact amount."});
      return res.json({data:await db.transaction(tx=>issueWork(tx,b,l,actor,request.data))});
    }
    const input=executeSchema.safeParse(req.body);
    const scope=storeIdentity(),counter=req.terminal?.terminalId;
    if(!input.success || !counter || !scope || b!==scope.businessId || l!==scope.locationId)return res.sendStatus(400);
    const r=input.data;
    const data=await db.transaction(async tx=>{
      await useBudget(tx,b,l,undefined,[]);
      const job=await locked(tx,scope,r.id);
      check(job.actor===actor && (job.terms.team || req.membership?.roleSlug==="owner") && job.terms.amount===r.amount && r.digest===sha256OfJson(job));
      if(job.terms.team)check(await allowed(tx,b,l,actor,job.kind));
      check(r.action==="completed" || !r.instruction);
      if(r.action==="retry"){
        const updated=await tx.execute(sql`UPDATE store_delivery SET needs_review=false,attempts=0,next_attempt=now()
          WHERE id=${job.id} AND needs_review AND confirmed_at IS NULL`);
        check(updated.rowCount);return {id:r.id,action:r.action};
      }
      const session=(await tx.execute(sql`SELECT id FROM register_sessions WHERE business_id=${b} AND user_id=${actor}
        AND terminal_id=${counter} AND status='open'`)).rows[0];
      const d:Decision={...(r.instruction&&{instruction:r.instruction}),id:r.id,digest:r.digest,event:r.event,action:r.action,recorded_at:new Date().toISOString(),
        counter_id:counter,shift_id:session?Number(session.id):null};
      return commit(tx,job,d);
    });
    return res.json({data});
  }catch(error){return sendSafeError(res,error,"Check store history before repeating this operation.");}
}
export async function workList(req:Request,res:Response){
  if(!env.syncEnabled && req.membership?.roleSlug!=="owner")return res.sendStatus(403);
  try{
    res.set("Cache-Control","no-store");
    if(typeof req.query.statement==="string"){
      const id=z.uuid().parse(req.query.statement);
      const job=(await pool.query(`SELECT kind,target,actor FROM store_work WHERE id=$1 AND business_id=$2 AND location_id=$3
        AND (actor=$4 OR $5) AND kind IN ('supplier','collection')`,
        [id,getBusinessId(req),getLocationId(req),req.user!.id,!env.syncEnabled])).rows[0];
      if(!job || !(await db.transaction(tx=>allowed(tx,getBusinessId(req),getLocationId(req),req.user!.id,job.kind))))return res.sendStatus(403);
      const history=await pool.query(`SELECT d.event,d.recorded_at,d.counter_id,d.shift_id,
          coalesce(d.instruction->>'amount',w.terms->>'amount') AS amount,
          w.terms->'allowance'->>'balance' AS opening,s.confirmed_at,s.needs_review
        FROM store_work w JOIN store_decisions d USING(id) LEFT JOIN store_delivery s USING(id)
        WHERE w.business_id=$1 AND w.location_id=$2 AND w.actor=$3 AND w.kind=$4 AND w.target=$5 AND d.action='completed'
        ORDER BY d.recorded_at,d.event`,[getBusinessId(req),getLocationId(req),job.actor,job.kind,job.target]);
      return res.json({data:history.rows});
    }
    if(typeof req.query.options==="string"){
      if(env.syncEnabled && req.membership?.roleSlug!=="owner" && !(await db.transaction(async tx=>await allowed(tx,getBusinessId(req),getLocationId(req),req.user!.id,"order")||await allowed(tx,getBusinessId(req),getLocationId(req),req.user!.id,"dispatch"))))return res.sendStatus(403);
      return res.json({data:await options(getBusinessId(req),getLocationId(req),req.query.options,String(req.query.q??""),env.syncEnabled)});
    }
    if(typeof req.query.photo==="string"){
      if(req.membership?.roleSlug!=="owner" && !(await db.transaction(tx=>allowed(tx,getBusinessId(req),getLocationId(req),req.user!.id,"spend"))))return res.sendStatus(403);
      const key=z.uuid().parse(req.query.photo);
      const result=await pool.query(`SELECT d.instruction->>'photo' AS photo FROM store_decisions d
        JOIN store_work w USING(id) WHERE w.id=$1 AND w.business_id=$2 AND w.location_id=$3 AND w.actor=$4`,
        [key,getBusinessId(req),getLocationId(req),req.user!.id]);
      return res.json({data:result.rows[0]?.photo??null});
    }
    const {rows}=await pool.query(`SELECT w.id,w.kind,w.target,w.terms,w.digest,w.expires_at,d.event,d.action,
      d.review,d.instruction-'photo' AS instruction,d.instruction ? 'photo' AS attached,CASE WHEN w.terms->'allowance'->>'tracking'='serial' THEN (w.terms->'allowance'->>'balance')::numeric ELSE g.remaining END AS assigned,
      d.recorded_at,d.counter_id,d.shift_id,d.posting_id,s.remote_posting,s.needs_review,s.confirmed_at
      FROM store_work w LEFT JOIN store_decisions d USING(id) LEFT JOIN store_delivery s USING(id)
      LEFT JOIN store_budget g ON w.kind='count' AND g.business_id=w.business_id AND g.location_id=w.location_id
        AND g.generation=w.generation AND g.variant_id=w.target
      WHERE w.business_id=$1 AND w.location_id=$2 AND (w.actor=$3 OR ($5 AND w.terms ? 'team')) AND ($4::int IS NULL OR w.generation=$4)
        AND (d.id IS NOT NULL OR NOT EXISTS(SELECT FROM store_rule_stops x WHERE x.id::text=w.terms->'team'->>'rule'))
        AND (d.id IS NULL OR d.recorded_at>now()-interval '7 days' OR (s.id IS NOT NULL AND s.confirmed_at IS NULL))
      ORDER BY coalesce(s.needs_review,false) DESC,(d.id IS NULL) DESC,w.issued_at DESC LIMIT 100`,
      [getBusinessId(req),getLocationId(req),req.user!.id,storeIdentity()?.generation??null,!env.syncEnabled]);
    if(env.syncEnabled && req.membership?.roleSlug!=="owner"){
      const kinds=new Set(rows.filter(r=>r.terms.team).map(r=>r.kind));
      const permitted=await db.transaction(async tx=>{
        const valid=new Set<string>();
        for(const k of kinds)if(await allowed(tx,getBusinessId(req),getLocationId(req),req.user!.id,k))valid.add(k);
        return valid;
      });
      return res.json({data:{store:true,rows:rows.filter(r=>r.terms.team&&permitted.has(r.kind))}});
    }
    return res.json({data:{store:env.syncEnabled,rows}});
  }catch(error){return sendSafeError(res,error,"Store work unavailable.");}
}
export async function receiveWork(req:Request,res:Response){
  const a=getSyncAgent(req),input=resultSchema.safeParse(req.body);
  const generation=a.generation;
  if(env.syncEnabled || !generation || !input.success)return res.sendStatus(400);
  try{
    const writer={...a,generation,events:true};
    return res.json(await db.transaction(async tx=>{
      await checkWriter(tx,a.businessId,a.locationId,writer);
      const job=await locked(tx,writer,input.data.id);
      return commit(tx,job,input.data,writer);
    }));
  }catch(error){return sendSafeError(res,error,"Reconcile the store record against the original document.");}
}

const receiptSchema=z.object({id:z.uuid(),event:z.uuid(),action:resultSchema.shape.action,proof:digest,posting:id.nullable()});
const lookupSchema=z.strictObject({ids:z.array(z.uuid()).min(1).max(20)});

// Read-only recovery for a lost response, including after the retry limit.
// Never infer acceptance from the absence of a reservation on bootstrap.
export async function workReceipts(req:Request,res:Response){
  const a=getSyncAgent(req),input=lookupSchema.safeParse(req.body);
  if(env.syncEnabled || !a.generation || !input.success)return res.sendStatus(400);
  try{
    const receipts=await pool.query(`SELECT d.id,d.event,d.action,d.proof,d.posting_id AS posting
      FROM store_decisions d JOIN store_work w USING(id)
      WHERE w.business_id=$1 AND w.location_id=$2 AND w.generation=$3 AND w.id=ANY($4::uuid[])`,
      [a.businessId,a.locationId,a.generation,input.data.ids]);
    return res.set("Cache-Control","no-store").json({receipts:receipts.rows});
  }catch(error){return sendSafeError(res,error,"Could not verify store receipts.");}
}

export async function reconcileWork(scope:Scope,lookup:(body:{ids:string[]})=>Promise<unknown>){
  const args=[scope.businessId,scope.locationId,scope.generation];
  // Rotate unresolved cases, so old conflicts cannot starve later receipts.
  const pending=await pool.query(`WITH due AS (
    SELECT s.id FROM store_delivery s JOIN store_work w USING(id)
    WHERE w.business_id=$1 AND w.location_id=$2 AND w.generation=$3
      AND s.needs_review AND s.confirmed_at IS NULL AND s.next_attempt<=now()
    ORDER BY s.next_attempt,s.id LIMIT 20 FOR UPDATE OF s SKIP LOCKED
  ), claimed AS (
    UPDATE store_delivery s SET next_attempt=now()+interval '5 minutes'
    FROM due WHERE s.id=due.id RETURNING s.id
  ) SELECT d.id,d.event,d.action,d.proof,w.digest,d.recorded_at,d.counter_id,d.shift_id,d.instruction,d.review
    FROM claimed JOIN store_decisions d USING(id) JOIN store_work w USING(id)`,args);
  if(!pending.rows.length)return 0;
  const ids=pending.rows.map(r=>String(r.id));
  const reply=z.object({receipts:z.array(receiptSchema).max(ids.length)}).parse(await lookup({ids}));
  check(new Set(reply.receipts.map(r=>r.id)).size===reply.receipts.length);
  let count=0;
  for(const receipt of reply.receipts){
    const row=pending.rows.find(r=>r.id===receipt.id);
    if(!row || row.event!==receipt.event || row.action!==receipt.action || row.proof!==receipt.proof ||
      (receipt.posting===null)!==(row.action==="released"))continue;
    const {proof,instruction,review,recorded_at,...fields}=row;
    const decision=resultSchema.safeParse({...fields,recorded_at:recorded_at.toISOString(),
      ...(instruction&&{instruction}),...(review&&{review})});
    if(!decision.success || sha256OfJson(decision.data)!==proof)continue;
    const updated=await pool.query(`UPDATE store_delivery SET confirmed_at=now(),remote_posting=$2,needs_review=false
      WHERE id=$1 AND needs_review AND confirmed_at IS NULL AND (remote_posting IS NULL OR remote_posting=$2)`,
      [row.id,receipt.posting]);
    count+=updated.rowCount??0;
  }
  return count;
}

export async function sendWork(scope:Scope,send:(input:Decision)=>Promise<unknown>){
  const args=[scope.businessId,scope.locationId,scope.generation];
  const expired=await pool.query(`SELECT w.id FROM store_work w LEFT JOIN store_decisions d USING(id)
    WHERE business_id=$1 AND location_id=$2 AND generation=$3 AND d.id IS NULL AND (expires_at<=now() OR EXISTS(SELECT FROM store_rule_stops x WHERE x.id::text=w.terms->'team'->>'rule')) LIMIT 50`,args);
  for(const {id} of expired.rows){
    await db.transaction(async tx=>{
      const job=await locked(tx,scope,id);
      if((await tx.execute(sql`SELECT FROM store_decisions WHERE id=${id}`)).rowCount)return;
      await commit(tx,job,{id,event:randomUUID(),digest:sha256OfJson(job),action:"released",
        recorded_at:new Date().toISOString(),counter_id:null,shift_id:null});
    });
  }
  const due=await pool.query(`SELECT d.id,d.event,d.action,d.recorded_at,d.counter_id,d.shift_id,w.digest,d.proof,d.instruction,d.review
    FROM store_decisions d JOIN store_work w USING(id) JOIN store_delivery s USING(id)
    WHERE w.business_id=$1 AND w.location_id=$2 AND w.generation=$3
      AND s.confirmed_at IS NULL AND NOT s.needs_review AND s.next_attempt<=now()
      AND (w.terms->'team'->>'previous' IS NULL OR EXISTS(SELECT FROM store_delivery parent
        WHERE parent.id::text=w.terms->'team'->>'previous' AND parent.confirmed_at IS NOT NULL))
    ORDER BY d.recorded_at LIMIT 20`,args);
  for(const {proof,instruction:detail,review:approval,...row} of due.rows){
    try{
      const d=resultSchema.parse({...row,...(approval&&{review:approval}),...(detail&&{instruction:detail}),recorded_at:row.recorded_at.toISOString()});
      check(sha256OfJson(d)===proof);
      const reply=receiptSchema.parse(await send(d));
      check(reply.id===d.id && reply.event===d.event && reply.action===d.action && reply.proof===proof &&
        (reply.posting===null)===(d.action==="released"));
      await pool.query("UPDATE store_delivery SET confirmed_at=now(),remote_posting=$2,needs_review=false WHERE id=$1 AND confirmed_at IS NULL",
        [d.id,reply.posting]);
    }catch(error){
      const status=Number((error as {status?:number})?.status);
      await pool.query(`UPDATE store_delivery SET attempts=attempts+1,needs_review=attempts>=9 OR $2,
        next_attempt=now()+make_interval(secs=>least(300,5*power(2,least(attempts,6)))::int)
        WHERE id=$1 AND confirmed_at IS NULL`,[row.id,[400,403,409,422].includes(status)]);
      if(!status||status===401||status===403||status===429||status>=500)break;
    }
  }
}

// Run on an authenticated, matching bootstrap only. A failure here must
// never stall other queues. Each rule revalidates the issuer and target.
export async function refreshRules(b:number,l:number,generation:number){
  const due=await pool.query(`SELECT id FROM store_rules WHERE business_id=$1 AND location_id=$2 AND generation=$3
    AND disabled_at IS NULL AND next_check<=now() AND valid_until>now() ORDER BY next_check LIMIT 5`,[b,l,generation]);
  for(const {id} of due.rows){
    try{
      await db.transaction(async tx=>{
        const rule=(await tx.execute(sql`SELECT * FROM store_rules WHERE id=${id} AND disabled_at IS NULL AND next_check<=now()
          AND valid_until>now() FOR UPDATE SKIP LOCKED`)).rows[0];
        if(!rule)return;
        const config=issue.parse(rule.config);
        check(config.team?.renewDays && (await tx.execute(sql`SELECT FROM business_memberships m JOIN roles r ON r.id=m.role_id
          JOIN users u ON u.id=m.user_id WHERE m.business_id=${b} AND m.user_id=${rule.issuer} AND m.status='active'
          AND u.is_active AND r.slug='owner' FOR SHARE OF m,u`)).rowCount);
        const open=await tx.execute(sql`SELECT FROM store_work w LEFT JOIN store_decisions d USING(id)
          WHERE w.business_id=${b} AND w.location_id=${l} AND w.terms->'team'->>'rule'=${id}
          AND d.id IS NULL`);
        if(open.rowCount){
          await tx.execute(sql`UPDATE store_rules SET next_check=now()+interval '30 seconds',last_result='awaiting settlement' WHERE id=${id}`);
          return;
        }
        if(config.kind==="collection"||config.kind==="supplier"){
          const doc=config.kind==="collection"?sql`sales`:sql`purchases`;
          const balance=(await tx.execute(sql`SELECT due_amount FROM ${doc} WHERE business_id=${b} AND location_id=${l}
            AND id=${config.target}`)).rows[0];
          check(balance && Number(balance.due_amount)>0);
          config.amount=Math.min(config.amount,Number(balance.due_amount));
        }
        check(computeSubscriptionState((await getEntitlements(b,tx)).subscription).accessMode==="full",
          "Check subscription access before renewing store work.");
        const job=await issueWork(tx,b,l,Number(rule.issuer),{...config,id:randomUUID()},id);
        check(job.generation===generation);
        await tx.execute(sql`UPDATE store_rules SET next_check=${job.expires_at},last_result='renewed' WHERE id=${id}`);
      });
    }catch{
      await pool.query("UPDATE store_rules SET next_check=now()+interval '5 minutes',last_result='review' WHERE id=$1 AND disabled_at IS NULL",[id]);
    }
  }
}

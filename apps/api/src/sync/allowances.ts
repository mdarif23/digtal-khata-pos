import {sql} from "drizzle-orm";
import {z} from "zod";
import {pool} from "../db/schema/index.js";
import {financialLossPolicy} from "../modules/finance/financialLossPolicy.js";
import {recordAuditInTx,type Tx} from "../services/audit.js";
import {ConflictError} from "../utils/handleError.js";
import type {Work} from "./work.js";

const id=z.number().int().positive().max(2147483647);
const units=z.number().int().min(0).max(50000);
const money=z.number().min(0).max(50000).refine(v=>v===Number(v.toFixed(2)));
const short=z.string().trim().min(1).max(80);
const line=z.strictObject({
  variant:id,quantity:units.min(1),cost:money.positive(),received:units,
  tracking:z.enum(["none","batch","serial"]),
  serials:z.array(short).max(50).optional(),
  batch:short.optional(),expiry:z.iso.date().optional(),manufactured:z.iso.date().optional()
});
const approved=z.literal(true);
export const instruction=z.discriminatedUnion("type",[
  z.strictObject({type:z.enum(["collection","supplier"]),approved,amount:money.positive()}),
  z.strictObject({type:z.literal("spend"),approved,amount:money.positive(),title:short,payee:short,
    photo:z.string().max(60000).regex(/^\/9j\/[A-Za-z0-9+/]+=*$/).optional()}),
  z.strictObject({type:z.literal("order"),approved,amount:money,lines:z.array(line).min(1).max(10)}),
  z.strictObject({type:z.literal("count"),approved,expected:units,observed:units,
    serials:z.array(short).max(50).optional(),batch:short.optional(),recount:units.optional(),
    reason:z.enum(["damage","waste","shortage","count","found"])}),
  z.strictObject({type:z.literal("dispatch"),approved,variant:id,quantity:units.min(1)})
]);
export type Instruction=z.infer<typeof instruction>;
export const allowance=z.strictObject({serials:z.array(z.string()).max(50).optional(),tracking:z.enum(["none","serial","batch"]).optional(),unitCost:z.number().nonnegative().optional(),day:z.iso.date(),balance:z.number().nonnegative(),paymentAllowed:z.boolean()});
function requireValid(ok:unknown,message="Verify the store allowance, amount and document."):asserts ok{
  if(!ok)throw new ConflictError(message);
}

// Search only documents from the assigned location. On the LAN, the store
// already has the allocated invoices in work history and needs only the catalog.
export async function options(b:number,l:number,type:string,search:string,store:boolean){
  const term="%"+search.slice(0,80)+"%";
  if(store){
    requireValid(type==="catalog");
    return (await pool.query(`SELECT v.id,p.name||' · '||coalesce(v.sku,'#'||v.id) AS label,
      p.tracking_type AS tracking FROM product_variants v JOIN products p ON p.id=v.product_id
      WHERE v.business_id=$1 AND p.business_id=$1 AND v.status='active' AND p.status='active'
      AND concat_ws(' ',p.name,v.sku,v.id) ILIKE $2 ORDER BY p.name,v.id LIMIT 40`,[b,term])).rows;
  }
  const queries:Record<string,string>={
    collection:`SELECT s.id,c.name||' · '||s.invoice_number AS label,s.due_amount AS balance FROM sales s
      JOIN customers c ON c.id=s.customer_id AND c.business_id=s.business_id WHERE s.business_id=$1
      AND s.location_id=$2 AND s.status='completed' AND s.due_amount>0`,
    supplier:`SELECT p.id,s.name||' · '||p.purchase_order_number AS label,p.due_amount AS balance FROM purchases p
      JOIN suppliers s ON s.id=p.supplier_id AND s.business_id=p.business_id WHERE p.business_id=$1 AND p.location_id=$2 AND p.due_amount>0`,
    spend:`SELECT id,category_name AS label FROM expense_categories WHERE business_id=$1 AND archived_at IS NULL`,
    order:`SELECT id,name AS label FROM suppliers WHERE business_id=$1 AND status='active'`,
    dispatch:`SELECT id,name AS label FROM locations WHERE business_id=$1 AND id<>$2 AND status='active'`,
    count:`SELECT v.id,p.name||' · '||coalesce(v.sku,'#'||v.id) AS label,g.remaining AS balance
      FROM store_budget g JOIN product_variants v ON v.id=g.variant_id JOIN products p ON p.id=v.product_id
      WHERE g.business_id=$1 AND v.business_id=$1 AND g.location_id=$2
      UNION ALL SELECT v.id,p.name||' · '||v.sku AS label,s.quantity AS balance FROM inventory_stock s
      JOIN product_variants v ON v.id=s.variant_id JOIN products p ON p.id=v.product_id
      WHERE s.business_id=$1 AND s.location_id=$2 AND p.tracking_type='serial' AND s.quantity BETWEEN 0 AND 50`
  };
  requireValid(Object.hasOwn(queries,type));
  return (await pool.query(`SELECT * FROM (${queries[type]}) x WHERE $2::int>0 AND
    concat_ws(' ',id,label) ILIKE $3 ORDER BY label,id LIMIT 40`,[b,l,term])).rows;
}

export async function openAllowance(tx:Tx,b:number,l:number,k:string,t:number,amount:number,team=false){
  const info=(await tx.execute(sql`SELECT currency,to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') AS day
    FROM businesses WHERE id=${b}`)).rows[0]!;
  const day=String(info.day);
  await checkPeriod(tx,b,day);
  const policy=await financialLossPolicy(b,tx);
  let paymentAllowed=true;
  if(k==="order")paymentAllowed=!policy?.requireReviewedInvoice && amount<(policy?.supplierPaymentApprovalAmount??Infinity);
  if(k==="spend")requireValid(!policy?.cashExpenseApproval && !policy?.expenseCategoryIds?.includes(t)
    && amount<(policy?.expenseApprovalAmount??Infinity) && amount<(policy?.expenseDocumentationAmount??Infinity),
    "Expense approval or documentation requires online entry.");
  if(team&&k==="count"){
    const serialized=(await tx.execute(sql`SELECT p.name,s.id,s.quantity,s.reserved_quantity,
      browser_held_quantity(s.id)+stock_transfer_held_quantity(s.id)+pos_card_held_quantity(s.id) AS held,
      (SELECT landed_cost_per_unit FROM inventory_batches WHERE business_id=${b} AND location_id=${l}
        AND variant_id=${t} ORDER BY id DESC LIMIT 1) AS cost
      FROM inventory_stock s JOIN product_variants v ON s.variant_id=v.id JOIN products p ON p.id=v.product_id
      WHERE s.business_id=${b} AND s.location_id=${l} AND v.id=${t} AND p.tracking_type='serial' FOR UPDATE OF s`)).rows[0];
    if(serialized){
      requireValid(Number(serialized.quantity)<=50 && !Number(serialized.reserved_quantity) && !Number(serialized.held),
        "Reconcile existing serial reservations or count online.");
      const current=await tx.execute(sql`SELECT serial_number FROM serial_numbers WHERE business_id=${b} AND location_id=${l}
        AND variant_id=${t} AND status='in_stock' ORDER BY id FOR UPDATE`);
      requireValid(current.rowCount===Number(serialized.quantity),"Serial stock and inventory disagree.");
      return {amount,label:String(serialized.name),currency:String(info.currency),line:null,variant:t,cost:null,price:null,
        allowance:{day,balance:current.rowCount,paymentAllowed:false,tracking:"serial",serials:current.rows.map(r=>String(r.serial_number)),
          ...(Number(serialized.cost)>0?{unitCost:Number(serialized.cost)}:{})}};
    }
  }
  const r=(await tx.execute(k==="collection"?sql`SELECT c.name||' · '||s.invoice_number AS label,s.due_amount AS balance
      FROM sales s JOIN customers c ON c.id=s.customer_id AND c.business_id=s.business_id WHERE s.id=${t}
      AND s.business_id=${b} AND s.location_id=${l} AND s.status='completed' AND s.due_amount>=${amount} FOR UPDATE OF s`:
    k==="supplier"?sql`SELECT s.name||' · '||p.purchase_order_number AS label,p.due_amount AS balance
      FROM purchases p JOIN suppliers s ON s.id=p.supplier_id AND s.business_id=p.business_id WHERE p.id=${t}
      AND p.business_id=${b} AND p.location_id=${l} AND p.due_amount>=${amount}
      AND (p.currency IS NULL OR p.currency=${info.currency}) FOR UPDATE OF p`:
    k==="spend"?sql`SELECT category_name AS label FROM expense_categories WHERE business_id=${b} AND id=${t} AND archived_at IS NULL FOR SHARE`:
    k==="order"?sql`SELECT name AS label FROM suppliers WHERE business_id=${b} AND id=${t} AND status='active' FOR SHARE`:
    k==="dispatch"?sql`SELECT name AS label FROM locations WHERE business_id=${b} AND id=${t} AND id<>${l} AND status='active' FOR SHARE`:
    k==="count"?sql`SELECT p.name AS label,g.remaining AS balance,p.tracking_type AS tracking,
      (SELECT landed_cost_per_unit FROM inventory_batches ib WHERE ib.business_id=g.business_id AND ib.location_id=g.location_id
        AND ib.variant_id=g.variant_id ORDER BY ib.id DESC LIMIT 1) AS unit_cost,
      p.batch_expiry_date_required,p.batch_manufacture_date_required
      FROM store_budget g JOIN product_variants v ON v.id=g.variant_id
      JOIN products p ON p.id=v.product_id WHERE g.business_id=${b} AND g.location_id=${l} AND v.id=${t}
      AND (${team} OR (g.remaining>=${amount} AND p.tracking_type='none')) FOR UPDATE OF g`:
    sql`SELECT 1 WHERE false`)).rows[0];
  requireValid(r,"Refresh the document list and its available balance.");
  return {amount,label:String(r.label),currency:String(info.currency),line:null,variant:k==="count"?t:null,cost:null,price:null,
    allowance:{balance:Number(r.balance??amount),day,paymentAllowed,
      ...(team&&k==="count"?{tracking:r.tracking,...((r.tracking!=='batch'||!r.batch_expiry_date_required&&!r.batch_manufacture_date_required)&&Number(r.unit_cost)>0?
        {unitCost:Number(r.unit_cost)}:{})}:{})}};
}

async function checkPeriod(tx:Tx,b:number,day:string){
  requireValid(!(await tx.execute(sql`SELECT FROM accounting_periods WHERE business_id=${b}
    AND ${day}::date BETWEEN period_start AND period_end AND status='closed' FOR SHARE`)).rowCount,
    "This accounting period is closed. Reconcile before posting.");
}

export async function validateInstruction(tx:Tx,w:Work,i:Instruction,at:string,remote:boolean){
  const {business_id:b,location_id:l,terms:{allowance:a,amount:limit}}=w;
  requireValid(a && i.type===w.kind);
  const day=(await tx.execute(sql`SELECT to_char(${at}::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS day
    FROM businesses WHERE id=${b}`)).rows[0]?.day;
  requireValid(day===a.day,"The store business day changed. Reconcile before continuing.");
  await checkPeriod(tx,b,a.day);
  if("amount" in i)requireValid(i.amount<=limit);
  if(i.type==="spend" && i.photo){
    const photo=Buffer.from(i.photo,"base64");
    requireValid(photo.length>=20 && photo.toString("base64")===i.photo && photo.readUInt16BE(photo.length-2)===0xffd9);
  }
  if(i.type==="count"){
    const loss=i.expected-i.observed;
    requireValid(Math.abs(loss)<=limit && (loss===0)===(i.reason==="count") && (loss<0)===(i.reason==="found"),
      "Recount assigned units and check the reason and adjustment limit.");
    if(w.terms.team && loss!==0)requireValid(i.recount===i.observed,"Enter a matching recount.");
    if(loss<0)requireValid(w.terms.team && a.unitCost && a.unitCost*Math.abs(loss)<=50000,
      "A trusted cost and independent review are required for an overage.");
    requireValid(!i.serials?.length || a.tracking==="serial");
    if(i.serials || i.batch || a.tracking){
      requireValid((i.serials?.length??0)===(a.tracking==="serial"?Math.abs(loss):0) &&
        new Set(i.serials??[]).size===(i.serials?.length??0) && Boolean(i.batch)===(a.tracking==="batch" && loss!==0),
        "Verify the exact serials or batch for this variance.");
    }
    if(a.tracking==="serial"){
      requireValid(a.serials && i.expected===a.balance && (i.serials??[]).every(s=>a.serials!.includes(s)===(loss>0)),
        "Verify every serial against the original branch count.");
    }else if(!remote){
      const stock=await tx.execute(sql`SELECT FROM store_budget WHERE business_id=${b} AND location_id=${l}
        AND variant_id=${w.target} AND remaining=${i.expected} FOR UPDATE`);
      requireValid(stock.rowCount,"Assigned balance changed. Recount before committing.");
    }
  }
  if(i.type==="dispatch")requireValid(i.quantity<=limit);
  if(i.type!=="order" && i.type!=="dispatch")return;
  const variants=i.type==="order"?i.lines.map(item=>item.variant):[i.variant];
  requireValid(new Set(variants).size===variants.length,"Combine repeated purchase lines.");
  let total=0,received=0;
  const serials=new Set<string>();
  for(const variant of variants){
    const row=(await tx.execute(sql`SELECT p.tracking_type,p.batch_expiry_date_required,p.batch_manufacture_date_required
      FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
      WHERE v.id=${variant} AND v.business_id=${b} AND v.status='active' AND p.status='active' FOR SHARE OF p,v`)).rows[0];
    requireValid(row,"Select an active product.");
    if(i.type==="dispatch")continue;
    const x=i.lines.find(item=>item.variant===variant)!;
    requireValid(x.tracking===row.tracking_type && x.received<=x.quantity);
    total+=Math.round(x.cost*100)*x.quantity;
    received+=Math.round(x.cost*100)*x.received;
    if(x.tracking==="batch" && x.received){
      requireValid(x.batch && (!row.batch_expiry_date_required || x.expiry) && (!row.batch_manufacture_date_required || x.manufactured)
        && (!x.expiry || x.expiry>=a.day) && (!x.manufactured || x.manufactured<=a.day),"Check batch and dates.");
    }else requireValid(!x.batch && !x.expiry && !x.manufactured);
    requireValid((x.serials?.length??0)===(x.tracking==="serial"?x.received:0),"Enter each serial exactly once.");
    for(const serial of x.serials??[]){
      requireValid(!serials.has(serial.toLowerCase()),"Duplicate serial number.");
      serials.add(serial.toLowerCase());
    }
  }
  if(i.type==="order")requireValid(total<=Math.round(limit*100) && Math.round(i.amount*100)<=received
    && (i.amount===0 || a.paymentAllowed),"Check purchase limit, receipts and permitted cash.");
}

export async function postInstruction(tx:Tx,w:Work,i:Instruction,at:string){
  const {business_id:b,location_id:l,actor,target,id}=w;
  const day=w.terms.allowance!.day;
  if(i.type==="spend"){
    const {createExpenseInTx}=await import("../modules/expenses/expenses.service.js");
    requireValid((await tx.execute(sql`SELECT FROM expense_categories WHERE id=${target} AND business_id=${b}
      AND archived_at IS NULL FOR SHARE`)).rowCount);
    return (await createExpenseInTx(tx,b,l,actor,true,{title:i.title,payee:i.payee,amount:i.amount,expense_date:day,
      category_id:target,payment_method:"Cash",reference_no:id},day)).id;
  }
  if(i.type==="dispatch"){
    const {createTransfer}=await import("../modules/stockTransfers/stockTransfers.service.js");
    requireValid((await tx.execute(sql`SELECT FROM locations WHERE business_id=${b} AND id=${target} AND status='active' FOR SHARE`)).rowCount);
    return (await createTransfer(b,actor,!w.terms.team || w.terms.team.issuer===actor,{fromLocationId:l,toLocationId:target,requestId:id,
      items:[{variantId:i.variant,quantity:i.quantity}],notes:"Store request "+id},null,null,tx)).id;
  }
  requireValid(i.type==="order");
  const {createPurchaseInTx,createReceivePurchase}=await import("../modules/purchases/purchases.service.js");
  const {createPurchaseSchema}=await import("../modules/purchases/schemas/purchase.schema.js");
  const {receiveItemsFormSchema}=await import("../modules/purchases/schemas/receiveItem.schema.js");
  requireValid((await tx.execute(sql`SELECT FROM suppliers WHERE business_id=${b} AND id=${target} AND status='active' FOR SHARE`)).rowCount);
  const po=await createPurchaseInTx(tx,b,createPurchaseSchema.parse({supplierId:target,purchaseDate:at,
    notes:"Store order "+id,items:i.lines.map(x=>({variantId:x.variant,quantity:x.quantity,purchasePrice:x.cost}))}),
    {locationId:l,expectedDeliveryDate:null});
  await recordAuditInTx(tx,{businessId:b,locationId:l,actorUserId:actor,action:"purchase.create",
    entityType:"purchase",entityId:po.id,metadata:{storeWork:id}});
  const rows=(await tx.execute(sql`SELECT i.id,i.variant_id,v.selling_price FROM purchase_items i
    JOIN product_variants v ON v.id=i.variant_id WHERE i.business_id=${b} AND i.purchase_id=${po.id} FOR SHARE OF v`)).rows;
  const items=i.lines.filter(x=>x.received>0).map(x=>{
    const row=rows.find(r=>Number(r.variant_id)===x.variant);
    requireValid(row);
    return {itemId:row.id,trackingType:x.tracking,receiveNow:x.received,unitCost:x.cost,sellingPrice:Number(row.selling_price),
      batches:x.batch?[{batchNumber:x.batch,quantity:x.received,manufacturedDate:x.manufactured,expiryDate:x.expiry}]:[],
      serialNumbers:x.serials??[]};
  });
  if(items.length)await createReceivePurchase(b,l,receiveItemsFormSchema.parse({purchaseId:po.id,
    idempotencyKey:id,items,paymentAmount:i.amount,paymentMethod:"cash",paymentNotes:"Store order "+id}),
    actor,false,tx,day,new Date(at));
  return po.id;
}

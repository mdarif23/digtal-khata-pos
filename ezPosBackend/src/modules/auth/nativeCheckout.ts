import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { saleInputV1 } from "@ezpos/contracts";
import { z } from "zod";
import { installedQuotationPricing } from "../quotations/quotations.service.js";
import { checkInstalledLines, nativeDiscount, nativeCoupon, checkPricing, pricingEnabled } from "./registerPricing.js";
import { db, pool } from "../../db/schema/index.js";
import { recordAuditInTx } from "../../services/audit.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { createSale, getSaleReceipt } from "../sales/sales.service.js";
import type { registerAccess } from "./registerOperations.js";

type Actor = Awaited<ReturnType<typeof registerAccess>>;
const snapshotSchema = z.object({
  locationId:z.number(),customerId:z.number().nullable(),
  discount:nativeDiscount.optional(),couponCode:nativeCoupon.optional(),
  items:z.array(z.object({variantId:z.number(),quantity:z.number(),discount:nativeDiscount.optional()})),
  priced:z.array(z.object({variantId:z.number(),quantity:z.number(),unitPrice:z.number(),discount:z.number()})),
});
type Conversion = { action:"convert"; key:string; id:number; version:string; shiftId:number; total:number };
const conflict = () => new ConflictError("Check the original quotation, shift and payment before taking cash again.");

// The same owner and receipt protocol as holds, but ownership, document link,
// stock and register entries are committed by the sale engine in one transaction.
export async function convertNative({b,l,t,u,owner,can}:Actor, c:Conversion) {
  const digest=createHash("sha256").update(JSON.stringify(c)).digest("hex");
  async function previous() {
    const prior=(await pool.query(`SELECT owner_digest,request_digest,result FROM native_basket_operations WHERE op=$1`,[c.key])).rows[0];
    if(!prior) return null;
    if(prior.owner_digest!==owner || prior.request_digest!==digest) throw conflict();
    return prior.result;
  }
  const saved=await previous();
  if(saved) return saved;
  const quote=(await pool.query(`SELECT quote_number,customer_id,vat_percent::float8 AS vat,
    grand_total::float8 AS total,updated_at::text AS version,status FROM quotations
    WHERE business_id=$1 AND location_id=$2 AND id=$3`,[b,l,c.id])).rows[0];
  if(!quote || quote.version!==c.version || quote.total!==c.total || !["sent","accepted"].includes(quote.status)) {
    const completed=await previous();
    if(completed) return completed;
    throw conflict();
  }
  if(quote.customer_id && !can("customers.view")) throw new ForbiddenError("Customer permission required.");
  const items=(await pool.query(`SELECT variant_id AS "variantId",quantity::float8 AS quantity,
    unit_price::float8 AS "unitPrice",discount::float8 AS discount FROM quotation_items
    WHERE business_id=$1 AND quotation_id=$2 ORDER BY id`,[b,c.id])).rows;
  const savedPricing=await installedQuotationPricing(db,b,c.id);
  const snapshot=savedPricing ? snapshotSchema.parse(savedPricing) : null;
  checkInstalledLines(items.map(i=>({quantity:i.quantity})),false);
  if(!items.length || items.some(i=>i.discount && !snapshot))
    throw new ConflictError("Use web conversion for this quotation.");
  if(snapshot) {
    if(!pricingEnabled()) throw new ForbiddenError("Connected pricing is unavailable.");
    checkPricing(snapshot,can("pos.apply_discount"));
    if(snapshot.locationId!==l || snapshot.customerId!==quote.customer_id ||
       snapshot.priced.length!==items.length || snapshot.items.length!==items.length ||
       snapshot.priced.some((p,index)=>{
         const row=items[index];
         return row.variantId!==p.variantId || row.quantity!==p.quantity ||
           row.unitPrice!==p.unitPrice || row.discount!==p.discount;
       })) throw conflict();
  }
  const data=saleInputV1.parse({
    customerId:quote.customer_id,saleDate:new Date().toISOString(),
    items:items.map(i=>({...i,discount:snapshot?.items.find(x=>x.variantId===i.variantId)?.discount ?? null})),
    idempotencyKey:c.key,
    ...(snapshot?.couponCode && {couponCode:snapshot.couponCode}),
    payments:[{method:"cash",amount:c.total,tendered:c.total}],
    reviewedTotal:c.total,vatPercent:quote.vat,discount:snapshot?.discount ?? null,
  });
  try {
    await createSale(b,l,u,data,t,{
      desktopShift:c.shiftId,
      event:{
        async lock(tx) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${owner},0))`);
          if((await tx.execute(sql`SELECT op FROM native_basket_operations WHERE op=${c.key}
            OR (owner_digest=${owner} AND acknowledged_at IS NULL)`)).rowCount) throw conflict();
          const row=await tx.execute(sql`SELECT id FROM quotations
            WHERE business_id=${b} AND location_id=${l} AND id=${c.id} AND updated_at::text=${c.version}
              AND status IN ('sent','accepted') AND converted_sale_id IS NULL AND grand_total=${c.total}
              AND (valid_until IS NULL OR valid_until >= (now() AT TIME ZONE
                (SELECT timezone FROM businesses WHERE id=${b}))::date) FOR UPDATE`);
          if(!row.rowCount) throw conflict();
        },
        async commit(tx,sale) {
          if(Number(sale.finalTotal)!==c.total) throw conflict();
          const reply={action:c.action,key:c.key,id:c.id,quoteNumber:quote.quote_number,
            invoice:sale.invoiceNumber,saleId:sale.id,total:c.total};
          await tx.execute(sql`UPDATE quotations SET status='converted',converted_sale_id=${sale.id},
            converted_at=now(),updated_at=now() WHERE business_id=${b} AND id=${c.id}`);
          await recordAuditInTx(tx,{businessId:b,actorUserId:u,action:"quotation.converted",
            entityType:"quotation",entityId:c.id,metadata:{saleId:sale.id,quoteNumber:quote.quote_number,grandTotal:c.total}});
          await tx.execute(sql`INSERT INTO native_basket_operations(op,owner_digest,request_digest,result)
            VALUES(${c.key},${owner},${digest},${JSON.stringify(reply)}::jsonb)`);
        },
      },
    });
  } catch(error) {
    const receipt=await previous();
    if(receipt) return receipt;
    throw error;
  }
  const receipt=await previous();
  if(!receipt) throw conflict();
  return receipt;
}

// Only original counter receipts. No customer contact, processor reference or
// other cashier's account data is sent to a cashier's device.
export async function receiptPage({b,l,u,t,role}:Actor,search:string,before?:number) {
  const branch=role==="owner" || role==="manager";
  // Match the receipt reader. Drizzle stores this timestamp as UTC without a
  // zone. An unqualified pg timestamp would use the API host's local zone.
  const rows=(await pool.query(`SELECT id,invoice_number AS invoice,purchase_date AT TIME ZONE 'UTC' AS date,status,counter_delivery AS delivery,
      final_total::float8 AS total,due_amount::float8 AS due
    FROM sales WHERE business_id=$1 AND location_id=$2 AND channel='pos'
      AND ($3 OR (cashier_user_id=$4 AND terminal_id=$5))
      AND ($6::int IS NULL OR id<$6) AND strpos(lower(invoice_number),lower($7))>0
    ORDER BY id DESC LIMIT 21`,[b,l,branch,u,t,before??null,search])).rows;
  return {items:rows.slice(0,20),more:rows.length>20,branch};
}
export async function receiptDetail({b,l,u,t,role}:Actor,id:number) {
  const branch=role==="owner" || role==="manager";
  const row=(await pool.query(`SELECT status FROM sales WHERE business_id=$1 AND location_id=$2 AND id=$3
    AND channel='pos' AND ($4 OR (cashier_user_id=$5 AND terminal_id=$6))`,
    [b,l,id,branch,u,t])).rows[0];
  if(!row) throw new NotFoundError("Receipt unavailable.");
  const r=await getSaleReceipt(b,id,[l],{includeCouponInDiscount:true});
  return {id,invoice:r.invoiceNumber,date:r.saleDate,status:row.status,total:r.finalTotal,due:r.dueAmount,
    discount:r.discount,vat:r.vat,charges:r.chargesTotal,change:r.change,
    ...(r.counterDelivery && {delivery:true,deliveryFee:r.deliveryFee}),
    chargeLines:r.charges.map(({label,amount})=>({label,amount})),
    items:r.items.map(i=>({name:i.productName,variant:i.variantName,quantity:i.enteredQuantity??i.quantity,
      unit:i.enteredUnitAbbreviation??i.unitName??"pc",unitPrice:i.enteredUnitPrice??i.unitPrice,
      overridden:i.priceAdjustments.some(a=>a.kind==="manual"),total:i.lineTotal,serials:i.serialNumbers??[]})),
    payments:r.payments.map(p=>({method:p.method,amount:p.amount}))};
}

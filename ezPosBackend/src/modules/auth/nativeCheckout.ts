import type { QuotedPack } from "../../db/schema/posCardCheckouts.js";
import { createReceiptShareLink } from "../../services/receiptShare.js";
import { env } from "../../config/env.js";
import { getCardCheckout, reconcileCardCheckout, startCardCheckout } from "../sales/posCardCheckout.service.js";
import { lockRedemption, tradeEnabled, tradeRights, verifiedMethods } from "./trade.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { saleInputV1 } from "@ezpos/contracts";
import { z } from "zod";
import { installedQuotationPricing } from "../quotations/quotations.service.js";
import { advancedBasket, basketEntries, checkBasketAccess, extrasSchema } from "./advancedBaskets.js";
import { resolvePack } from "../uom/resolvePack.js";
import { checkInstalledLines, nativeDiscount, nativeCoupon, checkPricing, pricingEnabled } from "../pricing/registerPricing.js";
import { db, pool } from "../../db/schema/index.js";
import { lockCounterMode } from "../businesses/checkoutAccess.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { createSale, getSaleReceipt } from "../sales/sales.service.js";
import { ownShift, type registerAccess } from "./registerOperations.js";

type Actor = Awaited<ReturnType<typeof registerAccess>>;
const snapshotSchema = z.object({
  locationId:z.number(),customerId:z.number().nullable(),
  discount:nativeDiscount.optional(),couponCode:nativeCoupon.optional(),
  items:basketEntries,...extrasSchema.shape,deliveryFee:z.number().nonnegative().optional(),
  priced:z.array(z.object({variantId:z.number(),quantity:z.number(),unitPrice:z.number(),discount:z.number(),packUnit:z.string().min(1).optional(),conversionFactor:z.number().int().positive().optional()})),
});
// Exclude recipient data and override reasons from branch quotation history.
export async function quotationExtras(actor:Actor,id:number) {
  const saved=await installedQuotationPricing(db,actor.b,id);
  if(!saved) return {};
  const snapshot=snapshotSchema.parse(saved);
  if(snapshot.locationId!==actor.l) throw new ForbiddenError("Check the quotation branch.");
  if(!advancedBasket(snapshot.items,snapshot)) return {};
  const ordered=[...snapshot.items].sort((a,b)=>a.variantId-b.variantId);
  return {
    packaged:ordered.some(i=>i.uomConversionId),
    advanced:true,deliveryFee:snapshot.deliveryFee,charges:snapshot.charges,
    selections:snapshot.priced.map((_,index)=>{
      const i=ordered[index];
      return {overridden:!!i?.priceOverride,...(actor.can("inventory.view") &&
        {batchId:i?.batchId,serialNumbers:i?.serialNumbers})};
    }),
  };
}
const money=z.number().positive().max(99999999.99).multipleOf(0.01);
export const splitPayment=z.discriminatedUnion("method",[
  z.object({method:z.literal("due"),cash:money}).strict(),
  z.object({method:z.literal("store_credit"),cash:money}).strict(),
  z.object({method:z.literal("loyalty_points"),cash:money,points:money}).strict(),
]);

export async function quotationMethods(actor:Actor) {
  if(!await tradeEnabled()) return;
  const {due,store_credit,loyalty_points,split,redemption}=await tradeRights(actor);
  if(split && (due || store_credit || loyalty_points)) return {due,store_credit,loyalty_points,redemption};
}

type Conversion = { packs?:true|undefined; advanced?:true|undefined; key:string; id:number; version:string; shiftId:number; total:number } & (
  {action:"convert";payment?:z.infer<typeof splitPayment>|undefined} |
  {action:"verified";method:"card"|"bangla_qr";cash:number}
);

export async function quotationGateways(actor:Actor) {
  if(!await tradeEnabled()) return;
  const rights=await tradeRights(actor);
  const methods=await verifiedMethods(actor.b,rights);
  if(methods.card || methods.bangla_qr) return {...methods,split:rights.split};
}

// Read only the original installation's signed-in cashier result. Never trust
// a client-supplied amount, transaction status, QR payload or bank reference.
export async function quotationPayment(actor:Actor,key:string,refresh:boolean) {
  const {b,l,u,t,owner}=actor;
  const saved=(await pool.query(`SELECT result FROM native_basket_operations
    WHERE op=$1 AND owner_digest=$2 AND result->>'action'='verified'`,[key,owner])).rows[0]?.result;
  if(!saved || !actor.can("quotations.view")) throw conflict();
  const checkout=await getCardCheckout(b,l,key);
  if(checkout.cashierId!==u || checkout.terminalId!==t || checkout.transactionId!==saved.transactionId ||
     checkout.payload.nativeQuotation?.id!==saved.id || checkout.payload.nativeShift!==saved.shiftId ||
     checkout.paymentMethod!==saved.method || checkout.amount!==saved.balance) throw conflict();
  const result=refresh && (checkout.status==="pending" || checkout.status==="review" && !checkout.reviewReason)
    ?await reconcileCardCheckout(checkout):checkout;
  const active=result.status==="pending" && result.holdExpiresAt && result.holdExpiresAt.getTime()>Date.now();
  const sale=result.saleId?(await pool.query(`SELECT id AS "saleId",invoice_number AS invoice FROM sales
    WHERE id=$1 AND business_id=$2 AND location_id=$3`,[result.saleId,b,l])).rows[0]:undefined;
  return {...saved,...sale,status:result.status,
    ...(active && actor.can("quotations.convert") && {code:result.qrPayload??result.gatewayUrl})};
}
const conflict = () => new ConflictError("Check the original quotation, shift and payment before taking payment again.");

// The same owner and receipt protocol as holds, but ownership, document link,
// stock and register entries are committed by the sale engine in one transaction.
export async function convertNative(actor:Actor, c:Conversion) {
  const {b,l,t,u,owner,can}=actor;
  const digest=createHash("sha256").update(JSON.stringify(c)).digest("hex");
  async function previous() {
    const prior=(await pool.query(`SELECT owner_digest,request_digest,result FROM native_basket_operations WHERE op=$1`,[c.key])).rows[0];
    if(!prior) return null;
    if(prior.owner_digest!==owner || prior.request_digest!==digest) throw conflict();
    return c.action==="verified"?quotationPayment(actor,c.key,false):prior.result;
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
  // Legacy snapshots may be in cart order. Both pricing and the document
  // sort stably by variant, preserving distinct selling units within a SKU.
  const ordered=snapshot ? [...snapshot.items].sort((a,b)=>a.variantId-b.variantId) : [];
  const packs:QuotedPack[]=[];
  if(snapshot) {
    if(!pricingEnabled()) throw new ForbiddenError("Connected pricing is unavailable.");
    if(advancedBasket(snapshot.items,snapshot) && !c.advanced) throw conflict();
    checkBasketAccess(actor,snapshot.items,snapshot);
    checkPricing(snapshot,can("pos.apply_discount"));
    if(snapshot.delivery && snapshot.deliveryFee==null) throw conflict();
    if(snapshot.locationId!==l || snapshot.customerId!==quote.customer_id ||
       snapshot.priced.length!==items.length || snapshot.items.length!==items.length ||
       snapshot.priced.some((p,index)=>{
         const row=items[index];
         const original=ordered[index];
         if(original?.uomConversionId) {
           if(!c.packs || !p.packUnit || !p.conversionFactor || p.conversionFactor!==original.conversionFactor) throw conflict();
           packs.push({index,variantId:p.variantId,quantity:p.quantity,unitPrice:p.unitPrice,unit:p.packUnit,
             uomConversionId:original.uomConversionId,conversionFactor:p.conversionFactor});
         }
         return !original || original.variantId!==p.variantId || original.quantity!==p.quantity || row.variantId!==p.variantId || row.quantity!==p.quantity ||
           row.unitPrice!==p.unitPrice || row.discount!==p.discount;
       })) throw conflict();
  }
  const payment=c.action==="convert"?c.payment:undefined;
  const cash=c.action==="verified"?c.cash:payment?.cash??c.total;
  const balance=roundMoney(c.total-cash);
  if(payment && (!quote.customer_id || balance<=0 || !(await quotationMethods(actor))?.[payment.method]))
    throw new ForbiddenError("Check split payment access, customer and cash portion.");
  if(c.action==="verified"){
    const methods=await quotationGateways(actor);
    if(!methods?.[c.method] || balance<=0 || (cash>0 && !methods.split))
      throw new ForbiddenError("Check verified payment access and the cash portion.");
  }
  const cashLine=cash?[{method:"cash",amount:cash,tendered:cash}]:[];
  const data=saleInputV1.parse({
    customerId:quote.customer_id,saleDate:new Date().toISOString(),
    items:items.map((i,index)=>{
      const original=ordered[index];
      return {...i,...original,discount:original?.discount??null,
        ...(original?.uomConversionId && (original.batchId || original.serialNumbers) &&
          {trackedPackSize:original.conversionFactor})};
    }),
    ...(snapshot?.delivery && {delivery:{...snapshot.delivery,quotedFee:snapshot.deliveryFee}}),
    ...(snapshot?.charges && {charges:snapshot.charges}),
    idempotencyKey:c.key,
    ...(snapshot?.couponCode && {couponCode:snapshot.couponCode}),
    payments:c.action==="verified"?[{method:c.method,amount:balance},...cashLine]:
      [...cashLine,...(payment?[{method:payment.method,amount:balance}]:[])],
    reviewedTotal:c.total,vatPercent:quote.vat,discount:snapshot?.discount ?? null,
  });
  const lock=async (tx:Tx)=>{
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${owner},0))`);
    if((await tx.execute(sql`SELECT op FROM native_basket_operations WHERE op=${c.key}
      OR (owner_digest=${owner} AND acknowledged_at IS NULL)`)).rowCount) throw conflict();
    if(c.action==="verified") await lockCounterMode(tx,b);
    for(const pack of packs) if(await resolvePack(tx,b,pack)!==pack.unit) throw conflict();
    if(payment || c.action==="verified") {
      await ownShift(tx,actor,c.shiftId);
      if((await tx.execute(sql`SELECT 1 FROM pos_card_checkouts WHERE business_id=${b}
        AND status IN ('pending','review') AND payload->>'nativeShift'=${String(c.shiftId)} LIMIT 1`)).rowCount)
        throw new ConflictError("Check the pending verified payment first.");
    }
    const row=await tx.execute(sql`SELECT id FROM quotations
      WHERE business_id=${b} AND location_id=${l} AND id=${c.id} AND updated_at::text=${c.version}
        AND status IN ('sent','accepted') AND converted_sale_id IS NULL AND grand_total=${c.total}
        AND (valid_until IS NULL OR valid_until >= (now() AT TIME ZONE
          (SELECT timezone FROM businesses WHERE id=${b}))::date) FOR UPDATE`);
    if(!row.rowCount) throw conflict();
    if(payment?.method==="loyalty_points") await lockRedemption(tx,b,balance,payment.points);
  };
  try {
    if(c.action==="verified") {
      await startCardCheckout({
        businessId:b,locationId:l,cashierId:u,terminalId:t,checkoutId:c.key,allowBelowMinimum:false,
        origin:env.corsOrigins[0]??env.backendUrl,paymentMethod:c.method,payload:data,
        native:{shiftId:c.shiftId,cash,canOverride:can("pricing.price_override"),
          quotation:{...(packs.length && {packs}),id:c.id,number:quote.quote_number,prior:quote.status,total:c.total,version:c.version},
          operation:{lock,async commit(tx,provider) {
            await tx.execute(sql`UPDATE quotations SET status='converting',converted_claimed_at=NULL
              WHERE id=${c.id} AND business_id=${b}`);
            const reply={action:c.action,id:c.id,quoteNumber:quote.quote_number,key:c.key,total:c.total,
              method:c.method,cash,balance,shiftId:c.shiftId,transactionId:provider.transactionId};
            await tx.execute(sql`INSERT INTO native_basket_operations(op,owner_digest,request_digest,result)
              VALUES(${c.key},${owner},${digest},${JSON.stringify(reply)}::jsonb)`);
          }},
        },
      });
    } else await createSale(b,l,u,data,t,{
      desktopShift:c.shiftId,installedOverride:can("pricing.price_override"),
      quotationPacks:packs,
      quotationTracking:!!snapshot?.items.some(i=>i.batchId || i.serialNumbers),
      event:{
        lock,
        ...(payment?.method==="due" && {quotationDue:balance}),
        async commit(tx,sale) {
          if(Number(sale.finalTotal)!==c.total) throw conflict();
          const reply={action:c.action,key:c.key,id:c.id,quoteNumber:quote.quote_number,
            invoice:sale.invoiceNumber,saleId:sale.id,total:c.total,...(payment && {payment,balance})};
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
// Use the business calendar for both date bounds. Stored purchase dates
// are UTC timestamps without a time zone. End dates include the whole day.
export async function receiptPage({b,l,u,t,role}:Actor, filter:{
  search:string; before?:number|undefined; from?:string|undefined; to?:string|undefined;
  refund?:"all"|"completed"|"partial"|"refunded"|undefined;
}) {
  const branch=role==="owner" || role==="manager";
  const rows=(await pool.query(`SELECT s.id,s.invoice_number AS invoice,s.purchase_date AT TIME ZONE 'UTC' AS date,
      s.status,s.counter_delivery AS delivery,s.final_total::float8 AS total,s.due_amount::float8 AS due,
      refunds.refunded,refunds.records>0 AS "hasReturns"
    FROM sales s JOIN businesses b ON b.id=s.business_id
    CROSS JOIN LATERAL (SELECT coalesce(sum(r.refund_total),0)::float8 AS refunded,count(*) AS records
      FROM sale_refunds r WHERE r.business_id=s.business_id AND r.sale_id=s.id) refunds
    WHERE s.business_id=$1 AND s.location_id=$2 AND s.channel='pos'
      AND ($3 OR (s.cashier_user_id=$4 AND s.terminal_id=$5))
      AND ($6::int IS NULL OR s.id<$6) AND strpos(lower(s.invoice_number),lower($7))>0
      AND ($8::date IS NULL OR s.purchase_date >= (($8::date::timestamp AT TIME ZONE b.timezone) AT TIME ZONE 'UTC'))
      AND ($9::date IS NULL OR s.purchase_date < ((($9::date+1)::timestamp AT TIME ZONE b.timezone) AT TIME ZONE 'UTC'))
      AND ($10='all' OR ($10='refunded' AND s.status='refunded') OR
        (s.status='completed' AND (($10='partial' AND refunds.records>0) OR ($10='completed' AND refunds.records=0))))
    ORDER BY s.id DESC LIMIT 21`,[b,l,branch,u,t,filter.before??null,filter.search,filter.from??null,filter.to??null,filter.refund??"all"])).rows;
  return {items:rows.slice(0,20),more:rows.length>20,branch};
}

// A configured, trusted web origin is required. Never use an origin from
// the caller or the payment provider to construct a bearer link.
function receiptOrigin() {
  try {
    const url=new URL(env.receiptWebOrigin);
    if(url.protocol==="https:" && url.origin===env.receiptWebOrigin.replace(/\/$/,"")) return url.origin;
  } catch { /* Links are optional. */ }
}

export async function receiptLink(actor:Actor,id:number) {
  const origin=receiptOrigin();
  if(!origin || !["owner","manager"].includes(actor.role)) throw new ForbiddenError("Receipt links are unavailable.");
  const receipt=await receiptDetail(actor,id);
  if(receipt.status!=="completed") throw new ConflictError("Choose a completed receipt.");
  const link=await createReceiptShareLink(actor.b,id,actor.u,24,[actor.l]);
  return {url:origin+link.url,expiresAt:link.expiresAt};
}

export async function receiptDetail({b,l,u,t,role}:Actor,id:number) {
  const branch=role==="owner" || role==="manager";
  const row=(await pool.query(`SELECT status,(SELECT coalesce(sum(refund_total),0)::float8 FROM sale_refunds WHERE business_id=$1 AND sale_id=$3) AS refunded FROM sales WHERE business_id=$1 AND location_id=$2 AND id=$3
    AND channel='pos' AND ($4 OR (cashier_user_id=$5 AND terminal_id=$6))`,
    [b,l,id,branch,u,t])).rows[0];
  if(!row) throw new NotFoundError("Receipt unavailable.");
  const r=await getSaleReceipt(b,id,[l],{includeCouponInDiscount:true});
  return {id,refunded:row.refunded,linkAvailable:branch && !!receiptOrigin() && row.status==="completed",
    business:r.business?.name,currency:r.business?.currency,invoice:r.invoiceNumber,date:r.saleDate,status:row.status,total:r.finalTotal,due:r.dueAmount,
    discount:r.discount,vat:r.vat,charges:r.chargesTotal,change:r.change,
    ...(r.counterDelivery && {delivery:true,deliveryFee:r.deliveryFee}),
    chargeLines:r.charges.map(({label,amount})=>({label,amount})),
    items:r.items.map(i=>({name:i.productName,variant:i.variantName,quantity:i.enteredQuantity??i.quantity,
      unit:i.enteredUnitAbbreviation??i.unitName??"pc",unitPrice:i.enteredUnitPrice??i.unitPrice,
      overridden:i.priceAdjustments.some(a=>a.kind==="manual"),total:i.lineTotal,serials:i.serialNumbers??[]})),
    payments:r.payments.map(p=>({method:p.method,amount:p.amount}))};
}

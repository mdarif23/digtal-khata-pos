import { createHash } from "node:crypto";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { advancedBasket, checkBasketAccess, extrasSchema, basketEntries, resolveSelection } from "./advancedBaskets.js";
import { resolvePack } from "../uom/resolvePack.js";
import { advancedEnabled, checkPricing, nativeCoupon, nativeDiscount, pricingEnabled } from "../pricing/registerPricing.js";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { heldSales } from "../../db/schema/heldSales.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { registerAccess } from "./registerOperations.js";
import { findCounterDeliveryFee } from "../commerce/deliveryZones.service.js";
import { quotationGateways, quotationPayment, quotationMethods, splitPayment, convertNative, receiptLink, receiptPage, receiptDetail, quotationExtras } from "./nativeCheckout.js";
import { getCurrentSession } from "../cashRegisters/cashRegisters.service.js";
import { createHeldSale, deleteHeldSale } from "../heldSales/heldSales.service.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { computeTotals as quotationTotals, createQuotation, transitionQuotation } from "../quotations/quotations.service.js";
import { quoteSaleTotals, type ReservedPricing } from "../sales/sales.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { lockCounterMode } from "../businesses/checkoutAccess.js";

const id = z.number().int().positive().max(2147483647);
const key = z.uuid();
const adjustments = { discount:nativeDiscount.optional(), couponCode:nativeCoupon.optional() };
const packageSupport = { packs:z.literal(true).optional() };
const capable = { advanced:z.literal(true).optional() };
const handoff = { ...packageSupport, handoff:z.literal(true).optional() };
const contextSchema=z.object({customerId:id.optional(),...extrasSchema.shape}).strict();
const heldPricing = z.object(adjustments).strict();
const offer = {
  ...adjustments, ...extrasSchema.shape, ...packageSupport, items: basketEntries, customerId: id.nullable(), notes: z.string().trim().max(500),
};
const command = z.discriminatedUnion("action", [
  z.object({action:z.literal("receipts"),search:z.string().trim().max(80),before:id.optional(),
    from:z.iso.date().optional(),to:z.iso.date().optional(),
    refund:z.enum(["all","completed","partial","refunded"]).optional()}).strict(),
  z.object({action:z.literal("receiptLink"),id}).strict(),
  z.object({action:z.literal("receipt"),id}).strict(),
  z.object({action:z.literal("verified"),...capable,...packageSupport,key,id,version:z.string().min(1).max(64),shiftId:id,
    total:z.number().positive().max(99999999.99).multipleOf(0.01),
    method:z.enum(["card","bangla_qr"]),cash:z.number().min(0).max(99999999.99).multipleOf(0.01)}).strict(),
  z.object({action:z.literal("checkPayment"),key}).strict(),
  z.object({action:z.literal("convert"),...capable,...packageSupport,payment:splitPayment.optional(),key,id,version:z.string().min(1).max(64),shiftId:id,
    total:z.number().positive().max(99999999.99).multipleOf(0.01)}).strict(),
  z.object({ action: z.literal("menu"), verified:z.literal(true).optional(), ...capable, ...handoff, search: z.string().trim().max(80).optional() }).strict(),
  z.object({ action: z.literal("detail"), id }).strict(),
  z.object({ action: z.literal("transition"), key, id, version:z.string().min(1).max(64),
    to:z.enum(["sent","accepted","rejected","cancelled"]) }).strict(),
  z.object({ action: z.literal("ack"), key }).strict(),
  z.object({ action: z.literal("hold"), key, ...adjustments, ...handoff, ...contextSchema.shape, items: basketEntries, name: z.string().trim().min(1).max(120) }).strict(),
  z.object({ action: z.literal("retrieve"), ...capable, ...handoff, key, id }).strict(),
  z.object({ action: z.literal("review"), ...offer }).strict(),
  z.object({ action: z.literal("quote"), key, ...offer, review: z.string().length(64) }).strict(),
]);
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const denied = () => new ForbiddenError("Check register and basket permissions.");
const unavailable = () => new ConflictError("Basket unavailable. Refresh the branch list.");
const standard = () => new BadRequestError("Use a supported basket and check connected pricing.");
export async function basketsEnabled() {
  return env.nativeBaskets && !env.syncEnabled &&
    !!(await pool.query("SELECT to_regclass('native_basket_operations') AS name")).rows[0].name;
}

export async function basketOperation(header: string | undefined, input: unknown) {
  if (!(await basketsEnabled())) throw denied();
  const actor = await registerAccess(header, true);
  const { b, l, u, t, owner, can } = actor;
  if (!can("pos.create_sale") || !can("products.view")) throw denied();
  const c = command.parse(input);
  const view = can("quotations.view"), create = can("quotations.create");
  const convert = env.nativeConversion && view && can("quotations.convert");
  const receipts = env.nativeReceipts && can("sales.view");
  if (c.action==="receipts" || c.action==="receipt" || c.action==="receiptLink") {
    if (!receipts) throw denied();
    if (c.action==="receiptLink") return receiptLink(actor,c.id);
    if (c.action==="receipts") {
      if(c.from && c.to && c.from>c.to) throw new BadRequestError("Check the receipt date range.");
      return receiptPage(actor,c);
    }
    return receiptDetail(actor,c.id);
  }
  if(c.action==="checkPayment") return quotationPayment(actor,c.key,true);
  if (c.action==="convert" || c.action==="verified") {
    if (!convert) throw denied();
    return convertNative(actor,c);
  }
  // RC.19 registers know about tracked lines, but cannot restore customer or delivery fields.
  function checkHandoff(value:unknown) {
    const result=value as (z.infer<typeof extrasSchema> & {action:string;items:z.infer<typeof basketEntries>;customer?:unknown})|null;
    if(result?.action!=="retrieve" && result?.action!=="hold") return;
    if(result.items.some(i=>"uomConversionId" in i && i.uomConversionId) &&
       (!("packs" in c && c.packs) || !advancedEnabled())) throw denied();
    if(result.customer || result.delivery || result.charges) {
      if(!("handoff" in c && c.handoff) || !advancedEnabled() || !can("customers.view")) throw denied();
      checkBasketAccess(actor,result.items,result);
    }
    if(result.action==="retrieve" && advancedBasket(result.items,{})) {
      if(!("advanced" in c && c.advanced)) throw standard();
      checkBasketAccess(actor,result.items,{});
    }
  }
  if (c.action === "menu") {
    const q = "%" + (c.search ?? "") + "%";
    let waiting = (await pool.query(
      "SELECT result - 'pricingSnapshot' AS result FROM native_basket_operations WHERE owner_digest=$1 AND acknowledged_at IS NULL", [owner],
    )).rows[0]?.result ?? null;
    if(waiting?.action==="verified") {
      if(!c.verified) throw new ConflictError("Check the verified quotation payment on an updated register.");
      waiting=await quotationPayment(actor,waiting.key,false);
    }
    checkHandoff(waiting);
    const supported=!!(c.advanced && c.handoff && advancedEnabled() && can("customers.view"));
    if (waiting?.action === "quote" && !create) throw denied();
    if (waiting?.action === "transition" && (!create || !view)) throw denied();
    if (waiting?.action === "convert" && !view) throw denied();
    const holds = (await pool.query(`
      SELECT id,name,created_at AS "createdAt",jsonb_array_length(items) AS count,
        items->0->'basketContext'->'delivery' IS NOT NULL AS delivery,
        CASE WHEN items->0->>'nativeOnly'='true' THEN 'installed'
          WHEN EXISTS (SELECT FROM jsonb_array_elements(items) line
            WHERE line->>'uomConversionId' IS NOT NULL OR line->>'batchId' IS NOT NULL OR
              line->>'priceOverride' IS NOT NULL OR jsonb_array_length(coalesce(nullif(line->'serialNumbers','null'::jsonb),'[]'::jsonb))>0)
          THEN 'web' ELSE 'shared' END AS compatibility
      FROM held_sales WHERE business_id=$1 AND location_id=$2 AND name ILIKE $3
        AND ($4 OR items->0->>'nativeOnly' IS DISTINCT FROM 'true')
        AND ($7 OR items->0->>'nativePacks' IS DISTINCT FROM 'true')
        AND ($5 OR items->0->'basketContext' IS NULL)
        AND ($6 OR (items->0->'basketContext'->'delivery' IS NULL AND items->0->'basketContext'->'charges' IS NULL))
        AND (expires_at IS NULL OR expires_at>now()) ORDER BY id DESC LIMIT 50`, [b,l,q,!!c.advanced,supported,env.nativeDelivery && pricingEnabled(),!!c.packs && advancedEnabled() && !!c.advanced])).rows;
    const quotes = view ? (await pool.query(`
      SELECT id,quote_number AS number,status,grand_total::float8 AS total FROM quotations
      WHERE business_id=$1 AND location_id=$2 AND quote_number ILIKE $3
      ORDER BY id DESC LIMIT 50`, [b,l,q])).rows : [];
    const shift=convert ? await getCurrentSession(b,u,{terminalId:t}) : null;
    return { receiptFilters:true,packQuotes:!!(c.packs && c.advanced && advancedEnabled() && pricingEnabled()), holds, quotes, waiting, create, view, convert, receipts, handoff:supported,
      methods:convert ? await quotationMethods(actor) : undefined,
      gateways:c.verified && convert ? await quotationGateways(actor) : undefined,
      shiftId:shift?.locationId===l && shift.terminalId===t ? shift.id : null };
  }
  if (c.action === "detail") {
    if (!view) throw denied();
    const row = (await pool.query(`
      SELECT q.id,q.quote_number AS number,q.status,
        (SELECT name FROM businesses WHERE id=q.business_id) AS business,
        (SELECT currency FROM businesses WHERE id=q.business_id) AS currency,q.grand_total::float8 AS total,q.updated_at::text AS version,
        q.converted_sale_id AS "saleId",
        q.vat_total::float8 AS vat,q.discount_total::float8 AS discount,q.notes,q.terms,q.valid_until AS "validUntil",
        CASE WHEN $4 THEN q.customer_name_snapshot END AS customer, ($4 AND q.customer_id IS NOT NULL) AS "linkedCustomer",
        (SELECT json_agg(json_build_object('name',i.variant_name_snapshot,'quantity',i.quantity,
          'price',i.unit_price,'total',i.line_total) ORDER BY i.id)
          FROM quotation_items i WHERE i.business_id=q.business_id AND i.quotation_id=q.id) AS items
      FROM quotations q WHERE q.business_id=$1 AND q.location_id=$2 AND q.id=$3`,
      [b,l,c.id,can("customers.view")])).rows[0];
    if (!row) throw new NotFoundError("Quotation unavailable.");
    const extras=await quotationExtras(actor,c.id);
    // The counter has one customer-facing text field. Installed delivery
    // quotes already show their generated fee terms as itemized charges.
    const {terms,...detail}=row;
    const itemized=extras.deliveryFee!=null || !!extras.charges?.length;
    const notes=terms && !itemized ? [terms,detail.notes && "Notes · "+detail.notes].filter(Boolean).join("\n") : detail.notes;
    return {...detail,notes,...extras};
  }
  if (c.action === "ack") {
    await db.transaction(async tx=>{
      const pending=(await tx.execute(sql`SELECT result FROM native_basket_operations
        WHERE op=${c.key} AND owner_digest=${owner} AND acknowledged_at IS NULL FOR UPDATE`)).rows[0];
      // Check once more before the phone opens the retrieved lines. A pack
      // could have changed while the cashier was reviewing a lost response.
      const saved=pending?.result as {action:string;items?:z.infer<typeof basketEntries>}|undefined;
      if(saved?.action==="retrieve" && saved.items?.some(i=>i.uomConversionId)){
        if(!advancedEnabled()) throw denied();
        for(const item of saved.items) await resolvePack(tx,b,item);
      }
      const updated=await tx.execute(sql`UPDATE native_basket_operations SET acknowledged_at=coalesce(acknowledged_at,now()),
        result=CASE WHEN result->>'action' IN ('hold','retrieve') THEN result-'delivery'-'customer' ELSE result END
        WHERE op=${c.key} AND owner_digest=${owner} AND (result->>'action'<>'verified' OR EXISTS (
          SELECT 1 FROM pos_card_checkouts WHERE business_id=${b} AND location_id=${l} AND checkout_id=${c.key}
          AND status IN ('completed','cancelled','failed','refunded'))) RETURNING op`);
      if(!updated.rowCount) throw unavailable();
    });
    return { key: c.key };
  }
  if (c.action==="transition" && (!create || !view)) throw denied();
  if ((c.action === "quote" || c.action === "review") &&
      (!create || (c.customerId !== null && !can("customers.view")))) throw denied();

  // Re-price every draft before saving. Web quotations represent a flat VAT
  // percentage, so reject baskets the document model cannot reproduce exactly.
  async function price(data: z.infer<typeof command> & { action: "quote" | "review" }, units: Map<number,string>) {
    const { items, customerId, notes } = data;
    if (customerId !== null && !(await pool.query(
      "SELECT id FROM customers WHERE business_id=$1 AND id=$2", [b,customerId])).rowCount)
      throw new BadRequestError("Customer unavailable.");
    checkPricing(data,can("pos.apply_discount"));
    let captured:ReservedPricing | undefined;
    const totals = await quoteSaleTotals(b,l,{items,customerId,cartDiscount:data.discount ?? null,
      couponCode:data.couponCode,deliveryZoneId:data.delivery?.zoneId,charges:data.charges,vatPercent:0},false,undefined,true,pricing=>{captured=pricing});
    if (totals.couponError) throw new BadRequestError(totals.couponError);
    const fees=roundMoney(totals.chargesTotal+(totals.deliveryFee??0));
    const savings=roundMoney(totals.itemsBase-totals.finalTotal+totals.vat+fees);
    if (!captured || !totals.installedNet || totals.marginProtection.reviewKey ||
        (savings && !pricingEnabled()) || totals.usesTaxRules || totals.finalTotal<=0)
      throw standard();
    // The sale engine sorts stably by variant. Keep each package in that
    // order, including a loose line for the same SKU. Never divide a rounded
    // per-piece price to reconstruct the customer's package price.
    const ordered = [...items].sort((a,b)=>a.variantId-b.variantId);
    const priced = captured.lines.map(({variantId,quantity,unitPrice,uomSnapshot},index) => {
      const entry=ordered[index]!;
      const packUnit=entry.uomConversionId ? units.get(entry.uomConversionId) : undefined;
      if(entry.variantId!==variantId || (uomSnapshot?.conversionId ?? undefined)!==entry.uomConversionId ||
         uomSnapshot?.conversionFactor!==entry.conversionFactor ||
         (uomSnapshot?.enteredQuantity??quantity)!==entry.quantity || (uomSnapshot && !packUnit)) throw standard();
      const price=uomSnapshot?.enteredUnitPrice??unitPrice;
      const gross=roundMoney(entry.quantity*price);
      if(gross!==roundMoney(quantity*unitPrice) || roundMoney(price)!==price) throw standard();
      return {variantId,quantity:entry.quantity,unitPrice:price,
        ...(packUnit && {packUnit,conversionFactor:entry.conversionFactor!}),
        discount:roundMoney(gross-totals.installedNet![index]!)};
    });
    // Fractional lines can have sub-cent gross amounts. Use the document's
    // rounding rules and refuse a draft that would disagree with checkout.
    const document = quotationTotals(priced,Number(totals.vatPercent));
    if (priced.some(i=>i.discount<0) || document.vatTotal!==totals.vat || roundMoney(document.grandTotal+fees)!==totals.finalTotal)
      throw standard();
    const terms=[
      ...(data.charges??[]).map(charge=>charge.label+" · "+charge.amount.toFixed(2)),
      ...(data.delivery?["Delivery · "+(totals.deliveryFee??0).toFixed(2)]:[]),
    ].join("\n");
    const draft = { items: priced, customerId, customerNameSnapshot:null, notes:notes || null,
      terms:terms||null, vatPercent:Number(totals.vatPercent) };
    // Persist the original instructions separately from the allocated document
    // amounts so conversion can validate live promotions and redeem coupons once.
    const pricingSnapshot = savings || data.discount || data.couponCode || items.some(i=>i.discount) || advancedBasket(items,data)
      ? {businessId:b,locationId:l,customerId,items:ordered,discount:data.discount,couponCode:data.couponCode,priced,
          delivery:data.delivery,deliveryFee:totals.deliveryFee,charges:data.charges}
      : undefined;
    return { draft, fees, deliveryFee:totals.deliveryFee, pricingSnapshot, review:hash([owner,draft,pricingSnapshot,totals.finalTotal]),
      total:totals.finalTotal, vat:totals.vat, savings };
  }

  const outcome = await db.transaction(async tx => {
    if (c.action !== "review") {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${owner}, 0))`);
      const prior = (await tx.execute(sql`SELECT owner_digest,request_digest,result - 'pricingSnapshot' AS result,acknowledged_at
        FROM native_basket_operations WHERE op=${c.key}`)).rows[0];
      if (prior) {
        if (prior.owner_digest !== owner || prior.request_digest !== hash(c) || prior.acknowledged_at) throw unavailable();
        checkHandoff(prior.result);
        return { reply:prior.result, notify:false };
      }
      if ((await tx.execute(sql`SELECT op FROM native_basket_operations
        WHERE owner_digest=${owner} AND acknowledged_at IS NULL`)).rows.length)
        throw new ConflictError("Check the previous basket result first.");
    }
    await lockCounterMode(tx,b);
    if (c.action==="transition") {
      // Recheck both the branch and the displayed revision under the same row lock
      // used by the web quotation service. A web edit requires a fresh review.
      const row = (await tx.execute(sql`SELECT quote_number,updated_at::text AS version,
        valid_until < (now() AT TIME ZONE (SELECT timezone FROM businesses WHERE id=${b}))::date AS expired
        FROM quotations WHERE id=${c.id} AND business_id=${b} AND location_id=${l} FOR UPDATE`)).rows[0];
      if (!row || row.version!==c.version || (row.expired && c.to!=="cancelled"))
        throw new ConflictError("Quotation changed or expired. Open it again.");
      const changed=await transitionQuotation(b,u,c.id,c.to,tx);
      const reply={...changed,key:c.key,action:c.action,quoteNumber:row.quote_number};
      await tx.execute(sql`INSERT INTO native_basket_operations(op,owner_digest,request_digest,result)
        VALUES (${c.key},${owner},${hash(c)},${JSON.stringify(reply)}::jsonb)`);
      return {reply,notify:false};
    }
    let items: z.infer<typeof basketEntries>;
    let pricing: z.infer<typeof heldPricing> = {};
    let context:z.infer<typeof contextSchema>={};
    let customer:{id:number;name:string;suffix:string|null}|undefined;
    if (c.action === "retrieve") {
      const [row] = await tx.select().from(heldSales).where(and(
        eq(heldSales.businessId,b), eq(heldSales.locationId,l), eq(heldSales.id,c.id),
        or(isNull(heldSales.expiresAt),gt(heldSales.expiresAt,new Date())),
      )).for("update");
      if (!row) throw unavailable();
      const nativeOnly=row.items[0]?.nativeOnly===true;
      if(nativeOnly && !c.advanced) throw standard();
      if (!nativeOnly && row.items.some(i=>i.uomConversionId || i.batchId || i.priceOverride || i.serialNumbers?.length))
        throw new ConflictError("Resume this hold on the web POS to preserve its stock selections.");
      if (row.items.some(i=>i.discount?.value && !pricingEnabled())) throw standard();
      if(nativeOnly) context=contextSchema.parse(row.items[0]?.basketContext??{});
      pricing = heldPricing.parse(row.items[0]?.basketPricing ?? {});
      const parsed = basketEntries.safeParse(row.items.map(({variantId,quantity,discount,batchId,serialNumbers,priceOverride,uomConversionId,conversionFactor})=>({
        variantId,quantity,...(discount?.value && {discount}),
        ...(nativeOnly && {batchId,serialNumbers,priceOverride,uomConversionId:uomConversionId??undefined,conversionFactor}),
      })));
      if (!parsed.success) throw standard();
      items = parsed.data;
    } else {
      items = c.items;
      if(c.action==="hold") context={customerId:c.customerId,delivery:c.delivery,charges:c.charges};
      pricing = {...(c.discount && {discount:c.discount}), ...(c.couponCode && {couponCode:c.couponCode})};
    }
    checkPricing({...pricing,items},can("pos.apply_discount"));
    checkBasketAccess(actor,items,c.action==="quote" || c.action==="review"?c:context);
    const extended=!!(context.customerId || context.delivery || context.charges);
    if(extended) {
      if(!("handoff" in c && c.handoff) || !advancedEnabled() || !can("customers.view")) throw denied();
      if(context.customerId) {
        const row=(await tx.execute(sql`SELECT id,name,right(phone,4) AS suffix FROM customers
          WHERE business_id=${b} AND id=${context.customerId} FOR SHARE`)).rows[0];
        if(!row) throw unavailable();
        customer={id:Number(row.id),name:String(row.name),suffix:row.suffix==null?null:String(row.suffix)};
      }
      // Never retain a quoted fee on a hold. The register reviews current pricing on resume.
      if(context.delivery && await findCounterDeliveryFee(tx,b,context.delivery.zoneId,0)===null)
        throw new ConflictError("Delivery zone unavailable. Check the branch settings.");
    }
    const restored={customer,delivery:context.delivery,charges:context.charges};
    const packed=items.some(i=>i.uomConversionId);
    if(packed && (!("packs" in c && c.packs) || !advancedEnabled())) throw denied();
    const ids = [...new Set(items.map(i => i.variantId))];
    if (new Set(items.map(i=>[i.variantId,i.uomConversionId??0].join("/"))).size!==items.length) throw standard();
    const variants = (await tx.execute(sql`
      SELECT v.id,p.name,v.sku,v.sold_by_weight,coalesce(p.tracking_type,'none') AS tracking,coalesce(un.abbreviation,'pc') AS unit
      FROM product_variants v JOIN products p ON p.business_id=v.business_id AND p.id=v.product_id
      LEFT JOIN units un ON un.id=p.unit_id AND un.business_id=p.business_id
      WHERE v.business_id=${b} AND v.id IN (${sql.join(ids.map(v=>sql`${v}`),sql`,`)})
        AND v.status='active' AND p.status='active'`)).rows;
    if (variants.length !== ids.length) throw standard();
    const units=new Map<number,string>();
    const resolved = [];
    for (const i of items) {
      const v = variants.find(v => v.id === i.variantId)!;
      const pack=await resolvePack(tx,b,i);
      if(pack) units.set(i.uomConversionId!,pack);
      const weighted=!pack && advancedEnabled() && v.sold_by_weight===true;
      if(!Number.isInteger(i.quantity) && !weighted)
        throw new BadRequestError("Fractional quantities require a connected weighed base unit.");
      const selection=await resolveSelection(actor,i,v.tracking,tx);
      resolved.push({...i,...selection,...(weighted && {soldByWeight:true}),productName:String(v.name).slice(0,255),sku:v.sku,unit:pack??String(v.unit)});
    }
    let reply;
    let snapshot: Awaited<ReturnType<typeof price>>["pricingSnapshot"];
    if (c.action === "hold") {
      const held = await createHeldSale({businessId:b,locationId:l,actorUserId:u,name:c.name,
        items:resolved.map(({variantId,quantity,productName,discount,priceOverride,batchId,serialNumbers,uomConversionId,conversionFactor},index)=>({
          variantId,quantity,productName,...(discount && {discount}),...(priceOverride && {priceOverride}),
          ...(batchId && {batchId}),...(serialNumbers && {serialNumbers}),
          ...(uomConversionId && {uomConversionId,conversionFactor:conversionFactor!,enteredQuantity:quantity}),
          ...(index===0 && packed && {nativePacks:true}),
          ...(index===0 && (packed || extended || advancedBasket(items,{})) && {nativeOnly:true}),
          ...(index===0 && extended && {basketContext:context}),
          ...(index===0 && (pricing.discount || pricing.couponCode) && {basketPricing:pricing}),
        }))},tx);
      reply = {action:c.action,key:c.key,...held,items,...pricing,...restored};
    } else if (c.action === "retrieve") {
      if (!(await deleteHeldSale(b,l,c.id,u,tx)).deleted) throw unavailable();
      reply = {action:c.action,key:c.key,id:c.id,items:resolved,...pricing,...restored};
    } else {
      const {draft,fees,deliveryFee,review,total,vat,savings,pricingSnapshot} = await price(c,units);
      if (c.action === "review") return { reply:{review,total,vat,savings,deliveryFee,charges:c.charges,
        ...(packed && {packages:draft.items.filter(i=>i.packUnit).map(i=>({
          name:variants.find(v=>v.id===i.variantId)!.name,quantity:i.quantity,unit:i.packUnit,
          factor:i.conversionFactor,price:i.unitPrice,
        }))})}, notify:false };
      if (review !== c.review) throw new ConflictError("Prices changed. Review the quotation again.");
      const quote = await createQuotation(b,l,u,draft,tx,fees);
      reply = {action:c.action,key:c.key,...quote,total};
      snapshot = pricingSnapshot;
    }
    await tx.execute(sql`INSERT INTO native_basket_operations(op,owner_digest,request_digest,result)
      VALUES (${c.key},${owner},${hash(c)},${JSON.stringify(snapshot ? {...reply,pricingSnapshot:snapshot} : reply)}::jsonb)`);
    return { reply, notify:c.action !== "quote" };
  });
  if (outcome.notify) publishRealtime(b,l,{kind:"held_sales.changed",locationId:l});
  return outcome.reply;
}

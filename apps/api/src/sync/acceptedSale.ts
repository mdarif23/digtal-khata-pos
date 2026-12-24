import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "../services/audit.js";
import { ConflictError } from "../utils/handleError.js";
import { sha256OfJson } from "../utils/canonicalJson.js";
import { storeIdentity } from "../store/runtime.js";
import type { TaxRuleSnapshot } from "../modules/sales/utils/cartPricing.js";
import type { CreateSalePayload } from "../modules/sales/schemas/sales.schema.js";

export const browserQuoteSchema=z.strictObject({
  total:z.number().nonnegative(),vat:z.number().nonnegative(),subtotal:z.number().nonnegative(),
  lines:z.array(z.strictObject({variantId:z.number().int().positive(),quantity:z.number().positive(),unitPrice:z.number().nonnegative()})).min(1),
});
export type BrowserQuote=z.infer<typeof browserQuoteSchema>;
const id=z.number().int().positive();
const row=z.record(z.string(),z.unknown());
const factsSchema=z.strictObject({
  currency:z.string().min(1), customerUuid:z.string().uuid().nullable(),
  subtotal:z.number(),discount:z.number(),vat:z.number(),total:z.number(),due:z.number(),change:z.number(),
  deliveryFee:z.number(),delivery:row.nullable(),commission:z.array(row).nullable(),
  lines:z.array(row).min(1),payments:z.array(row),charges:z.array(row),coupons:z.array(row),
  inventory:z.array(row),
});
export const acceptedSchema=z.strictObject({
  version:z.literal(1),revision:id,registerId:id.nullable(),browserKey:z.string().min(1).max(160).nullable(),
  cashGrant:z.uuid().optional(),facts:factsSchema,digest:z.string().regex(/^[0-9a-f]{64}$/),
});
export type Accepted=z.infer<typeof acceptedSchema>;
export type Replay={accepted:Accepted; origin:string; invoice:string; counter:number; shift:number|null;
  businessDay:string; generation:number; recordedAt:string};
type Policy=Record<string,Record<string,unknown>>;

export function requireAgreement(ok:unknown):asserts ok {
  if (!ok) throw new ConflictError("The accepted receipt differs from its policy or posting. Retain both references for review.","RECEIPT_MISMATCH");
}

// The agent supplies a revision number. Only the cloud's publication for this
// exact branch/generation can supply the corresponding historical list prices.
export async function replayPolicy(tx:Tx,business:number,location:number,user:number|null,data:CreateSalePayload,replay:Replay) {
  const {accepted}=replay;
  const result=await tx.execute(sql`SELECT p.rules,p.digest,b.currency,
      to_char(${replay.recordedAt}::timestamptz AT TIME ZONE b.timezone,'YYYY-MM-DD') AS day,
      r.slug='owner' AS owner,
      EXISTS(SELECT FROM user_location_assignments a WHERE a.business_id=b.id AND a.user_id=m.user_id AND a.location_id=${location}) AS assigned,
      ARRAY(SELECT DISTINCT k.key FROM permissions k JOIN role_permissions rp ON rp.permission_id=k.id
        WHERE rp.role_id=m.role_id OR rp.role_id IN (SELECT role_id FROM user_roles ur
          WHERE ur.business_id=b.id AND ur.user_id=m.user_id)) AS permissions
    FROM receipt_revision v JOIN receipt_policy p ON p.digest=v.digest JOIN businesses b ON b.id=v.business_id
    JOIN business_memberships m ON m.business_id=b.id AND m.user_id=${user} AND m.status='active'
    JOIN users u ON u.id=m.user_id AND u.is_active JOIN roles r ON r.id=m.role_id
    WHERE v.business_id=${business} AND v.location_id=${location} AND v.generation=${replay.generation}
      AND v.revision=${accepted.revision} FOR SHARE OF m,u`);
  const record=result.rows[0];
  requireAgreement(record && record.day===replay.businessDay && record.currency===accepted.facts.currency &&
    data.saleDate.toISOString()===replay.recordedAt && sha256OfJson(record.rules)===record.digest &&
    sha256OfJson(accepted.facts)===accepted.digest);
  const permissions=new Set(record.permissions as string[]);
  const allowed=(key:string)=>record.owner || permissions.has("*") || (record.assigned && permissions.has(key));
  requireAgreement(allowed("pos.create_sale"));
  if (data.items.some(i=>i.priceOverride)) requireAgreement(allowed("pricing.price_override"));
  if (data.discount?.value || data.items.some(i=>i.discount?.value)) requireAgreement(allowed("pos.apply_discount"));
  if (accepted.registerId!=null) {
    const register=await tx.execute(sql`SELECT id FROM registers WHERE business_id=${business} AND location_id=${location}
      AND id=${accepted.registerId}`);
    requireAgreement(register.rowCount);
  }
  const rules=record.rules as Policy;
  const prices=new Map<number,number>();
  const taxes=new Map<number,TaxRuleSnapshot[]>();
  const date=replay.businessDay;
  for (const item of data.items) {
    const variant=rules["product_variants/"+item.variantId];
    requireAgreement(variant && Number.isFinite(Number(variant.selling_price)));
    prices.set(item.variantId,Number(variant.selling_price));
    const prefix="product_taxes/"+variant.product_id+"/";
    const rates:TaxRuleSnapshot[]=[];
    for (const [key,link] of Object.entries(rules)) {
      if (!key.startsWith(prefix)) continue;
      const rate=rules["tax_rates/"+link.tax_rate_id];
      if (!rate?.is_active || (rate.valid_from && String(rate.valid_from)>date) ||
          (rate.valid_to && String(rate.valid_to)<date)) continue;
      rates.push({taxRateId:Number(rate.id),name:String(rate.name),rate:Number(rate.rate),isInclusive:Boolean(rate.is_inclusive)});
    }
    if (rates.length) taxes.set(item.variantId,rates.sort((a,b)=>a.taxRateId-b.taxRateId));
  }
  return {prices,taxes};
}

export function provisional(key:string|null) {
  return key ? "OFF-"+key.replaceAll("-","").slice(0,8).toUpperCase() : null;
}

// The legacy sale hash serialized Dates as {}. Keep those hashes readable,
// but check the original timestamp and authenticated counter separately.
export async function guardOfflineSale(tx: Tx, business: number, location: number,
  user: number | null, terminal: number | null, opId: string, sale: CreateSalePayload,
  replica = false) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"offline:"+business+":"+opId},0))`);
  const prior = await tx.execute(sql`SELECT a.sale_id, s.idempotency_key,
      s.idempotency_payload_hash, a.location_id, a.counter_id, a.cashier_id,
      s.purchase_date = (${sale.saleDate.toISOString()}::timestamptz AT TIME ZONE 'UTC') AS same_date
    FROM accepted_receipts a JOIN sales s ON s.business_id=a.business_id AND s.id=a.sale_id
    WHERE a.business_id=${business} AND a.browser_key=${opId} LIMIT 2`);
  if (prior.rows.length === 0) return;
  const row = prior.rows[0]!;
  if (replica || prior.rows.length !== 1 || row.location_id !== location || row.counter_id !== terminal ||
      row.cashier_id !== user || !row.same_date || !row.idempotency_payload_hash ||
      row.idempotency_key !== sale.idempotencyKey) {
    throw new ConflictError("Different or ambiguous offline receipt. Review the original operation before retrying.");
  }
  return Number(row.sale_id);
}

// Read the actual writes inside checkout, including the allocated batches and
// individual tax amounts. Never archive raw card codes, credentials or tokens.
export async function recordAcceptedSale(tx:Tx,business:number,location:number,saleId:number,
  change:number,browserKey:string|null,replay?:Replay,quote?:BrowserQuote):Promise<Accepted|undefined> {
  const store=storeIdentity();
  const result=await tx.execute(sql`SELECT s.sync_uuid,s.invoice_number,s.cashier_user_id,s.terminal_id,
    to_char(s.purchase_date AT TIME ZONE 'UTC' AT TIME ZONE b.timezone,'YYYY-MM-DD') AS day,
    session.id AS shift,session.register_id,
    (SELECT revision FROM store_revision WHERE business_id=s.business_id AND location_id=s.location_id
      AND generation=${store?.generation ?? null} AND stream='stock-catalog-v1') AS revision,
    jsonb_build_object('currency',b.currency,'customerUuid',c.client_uuid,
      'subtotal',s.subtotal,'discount',s.discount,'vat',s.vat,'total',s.final_total,'due',s.due_amount,'change',${change}::numeric,
      'deliveryFee',coalesce(s.delivery_fee,0),'delivery',CASE WHEN s.counter_delivery THEN jsonb_build_object(
        'name',s.shipping_name,'phone',s.shipping_phone,'address',s.shipping_address,'instructions',s.delivery_instructions) END,
      'commission',s.commission_attribution,
      'lines',(SELECT jsonb_agg((to_jsonb(i)-'id'-'sale_id'-'business_id') || jsonb_build_object(
        'serials',ARRAY(SELECT n.serial_number FROM serial_numbers n WHERE n.business_id=s.business_id AND n.sale_item_id=i.id ORDER BY n.serial_number),
        'batches',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.batch_id,'quantity',a.quantity,'variant',a.variant_id,
          'unitCost',a.unit_cost_at_consumption) ORDER BY a.id) FROM sale_item_batch_consumptions a
          WHERE a.business_id=s.business_id AND a.sale_item_id=i.id),'[]')) ORDER BY i.id)
        FROM sale_items i WHERE i.business_id=s.business_id AND i.sale_id=s.id),
      'payments',coalesce((SELECT jsonb_agg(jsonb_build_object('method',p.payment_method,'amount',p.amount,
        'tendered',p.tendered,'reference',p.reference,'verified',EXISTS(SELECT FROM sale_payment_intents t
          WHERE t.business_id=s.business_id AND t.captured_sale_payment_id=p.id AND t.status='captured' AND t.provider_txn_id IS NOT NULL))
          ORDER BY p.id) FROM sale_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id),'[]'),
      'charges',coalesce((SELECT jsonb_agg(jsonb_build_object('label',a.label,'amount',a.amount) ORDER BY a.sort_order)
        FROM sale_charges a WHERE a.business_id=s.business_id AND a.sale_id=s.id),'[]'),
      'coupons',coalesce((SELECT jsonb_agg(jsonb_build_object('id',a.coupon_id,'amount',a.discount_amount) ORDER BY a.id)
        FROM coupon_redemptions a WHERE a.business_id=s.business_id AND a.sale_id=s.id),'[]'),
      'inventory',coalesce((SELECT jsonb_agg(jsonb_build_object('variant',e.variant_id,'delta',e.delta) ORDER BY e.variant_id,e.delta)
        FROM stock_effects e WHERE e.business_id=s.business_id AND e.location_id=s.location_id
          AND e.sale_uuid=coalesce(${replay?.origin ?? null}::uuid,s.sync_uuid)),'[]')
    ) AS facts
    FROM sales s JOIN businesses b ON b.id=s.business_id LEFT JOIN customers c ON c.id=s.customer_id AND c.business_id=s.business_id
    LEFT JOIN LATERAL (SELECT rs.id,rs.register_id FROM register_transactions rt JOIN register_sessions rs
      ON rs.business_id=rt.business_id AND rs.id=rt.session_id WHERE rt.business_id=s.business_id AND rt.reference_type='sale'
      AND rt.reference_id=s.id ORDER BY rt.id LIMIT 1) session ON true
    WHERE s.business_id=${business} AND s.location_id=${location} AND s.id=${saleId}`);
  const record=result.rows[0]!;
  const facts=factsSchema.parse(record.facts);
  if (quote) {
    const lines=[...quote.lines].sort((a,b)=>a.variantId-b.variantId);
    requireAgreement(quote.total===facts.total && quote.subtotal===facts.subtotal && quote.vat===facts.vat &&
      lines.length===facts.lines.length && lines.every((line,i)=>{
        const actual=facts.lines[i]!;
        return line.variantId===actual.variant_id && line.quantity===(actual.entered_quantity ?? actual.quantity) &&
          line.unitPrice===(actual.entered_unit_price ?? actual.selling_price);
      }));
  }
  const digest=sha256OfJson(facts);
  if (replay) requireAgreement(digest===replay.accepted.digest && record.day===replay.businessDay);
  const registerId=replay ? replay.accepted.registerId : record.register_id as number|null;
  const revision=replay?.accepted.revision ?? (store ? Number(record.revision) : null);
  const key=replay ? replay.accepted.browserKey : browserKey;
  await tx.execute(sql`INSERT INTO accepted_receipts
    (business_id,location_id,sale_id,origin_uuid,business_day,currency,cashier_id,counter_id,register_id,shift_id,
     origin_generation,policy_revision,provisional,browser_key,store_invoice,cloud_invoice,facts,digest,initial_payment_ids)
    VALUES(${business},${location},${saleId},${replay?.origin ?? record.sync_uuid},${record.day},${facts.currency},
      ${record.cashier_user_id},${replay?.counter ?? record.terminal_id},${registerId},${replay ? replay.shift : record.shift},
      ${replay?.generation ?? store?.generation ?? null},${revision},${provisional(key)},${key},
      ${store ? record.invoice_number : replay?.invoice ?? null},${store ? null : record.invoice_number},
      ${JSON.stringify(facts)}::jsonb,${digest},ARRAY(SELECT id FROM sale_payments WHERE business_id=${business} AND sale_id=${saleId}))`);
  // Reserve before the sale becomes visible. The parent event carries the
  // grant identity even if the child arrives hours after the grant expires.
  let cashGrant=replay?.accepted.cashGrant;
  if ((store || cashGrant) && !facts.customerUuid && !facts.delivery && !facts.deliveryFee &&
      !facts.commission?.length && !facts.charges.length && !facts.coupons.length &&
      facts.total>0 && !facts.due && facts.payments.length===1 &&
      facts.payments[0]?.method==="cash" && facts.payments[0]?.amount===facts.total &&
      facts.lines.every(line=>Array.isArray(line.serials) && !line.serials.length)) {
    const held=await tx.execute(sql`INSERT INTO cash_holds
      (origin,business_id,location_id,sale_id,grant_id,shift_id,counter_id,actor,amount,digest)
      SELECT a.origin_uuid,a.business_id,a.location_id,a.sale_id,g.id,a.shift_id,a.counter_id,a.cashier_id,
        s.final_total,a.digest FROM accepted_receipts a JOIN sales s ON s.business_id=a.business_id AND s.id=a.sale_id
      JOIN cash_authority g ON g.business_id=a.business_id AND g.location_id=a.location_id
        AND g.actor=a.cashier_id AND g.generation=a.origin_generation AND g.currency=a.currency
      WHERE a.business_id=${business} AND a.sale_id=${saleId} AND s.customer_id IS NULL AND s.status='completed' AND s.channel=${store ? "pos" : "offline"}
        AND s.final_total<=g.ceiling AND a.shift_id IS NOT NULL AND a.counter_id IS NOT NULL AND
        ${cashGrant ? sql`g.id=${cashGrant}` : sql`g.valid_from<=clock_timestamp() AND g.valid_until>clock_timestamp()
          AND EXISTS(SELECT FROM register_sessions r WHERE r.id=a.shift_id AND r.business_id=a.business_id
          AND r.terminal_id=a.counter_id AND r.user_id=a.cashier_id AND r.status='open')`}
        ORDER BY g.valid_from DESC LIMIT 1 RETURNING grant_id`);
    if (cashGrant) requireAgreement(held.rowCount===1);
    cashGrant=held.rows[0]?.grant_id as string|undefined;
  } else requireAgreement(!cashGrant);
  if (store) return acceptedSchema.parse({version:1,revision,registerId,browserKey:key,facts,digest,cashGrant});
  return undefined;
}

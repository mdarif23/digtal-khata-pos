import { installedCommission, commissionChoices, checkCommission } from "./registerAttribution.js";
import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { saleInputV1, saleChargeSchema } from "@ezpos/contracts";
import { advancedEnabled, pricingEnabled, checkInstalledLines, nativeQuantity, checkPricing, nativeCoupon, nativeDiscount } from "../pricing/registerPricing.js";
import { basketLines, resolveSelection } from "./advancedBaskets.js";
import { resolvePack } from "../uom/resolvePack.js";
import { getLoyaltyProgram } from "../../services/loyalty.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { db, pool } from "../../db/schema/index.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { verifyPinAndMintApproval } from "../../services/managerApproval.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
} from "../../utils/handleError.js";
import { registerAccess, ownShift } from "./registerOperations.js";
import {
  installedPriceFields, installedPriceRights, applyInstalledPricing,
  pricePreviewSchema, previewInstalledPricing,
} from "./reviewPricing.js";
import {
  createSale,
  createMultipleRefunds,
  cancelSale,
  createSaleExchange,
  ExchangePreview,
  type TradeOperation,
  type ExchangePayload,
} from "../sales/sales.service.js";
import { getRefundPayoutStatus } from "../sales/refundAllocations.service.js";
import { createSalePayloadSchema, saleRefundRequestSchema } from "../sales/schemas/sales.schema.js";
import {
  getCardCheckout,
  startCardCheckout,
  reconcileCardCheckout,
} from "../sales/posCardCheckout.service.js";
import { resolveIntentProvider } from "../../services/payments/saleProviders.js";

const id = z.number().int().positive().max(2147483647),
  key = z.uuid();
const money = z.number().min(0).max(99999999.99).multipleOf(0.01);
const paymentLine = basketLines.element.extend({ uomConversionId: id.nullable(), trackedPackSize:id.optional(), batchScan:z.uuid().optional() })
  .refine(i=>!i.batchScan || (!!i.batchId && !i.serialNumbers),"Scan a label for the selected batch.")
  .refine(i=>!!i.trackedPackSize===!!(i.uomConversionId && (i.batchId || i.serialNumbers)),
    "Review the selected package size.");
const returnLine = z.object({
  saleItemId: id,
  quantity: nativeQuantity,
  packFactor: id.optional(),
  serialIds: z.array(id).min(1).max(100).refine(ids=>new Set(ids).size===ids.length).optional(),
}).strict();
const change = {
  key,
  shiftId: id,
  saleId: id,
  invoice: z.string().min(1).max(50),
  pin: z.string().regex(/^\d{4,8}$/),
  reason: z.string().trim().min(3).max(180),
};
const reversal = {
  category: saleRefundRequestSchema.shape.reason.optional(),
  disposition: saleRefundRequestSchema.shape.disposition.optional(),
};
const exchangeSelection = {
  ...reversal,
  shiftId:id, saleId:id, invoice:change.invoice,
  saleItemId: id,
  additional: z.array(id).min(1).max(99).optional(),
  partial: z.array(returnLine).min(1).max(100).optional(),
  replacements: z.array(paymentLine).min(1).max(100),
  charges:z.array(saleChargeSchema.extend({amount:money.positive()}).strict()).min(1).max(20).optional(),
  discount: nativeDiscount.optional(),
  couponCode: nativeCoupon.optional(),
  reviewedTotal: money.positive().optional(),
  customerId: id.nullable().optional(),
};
const giftCode = z.string().trim().max(32).regex(/^[A-Za-z0-9 -]+$/)
  .transform(code => code.replace(/[ -]/g, "").toUpperCase())
  .pipe(z.string().regex(/^[2-9A-HJ-NP-Z]{12}$/, "Enter the full gift card code."));
const tender = z.discriminatedUnion("method", [
  z.object({ method: z.literal("gift_card"), amount: money.positive(), code: giftCode }).strict(),
  z.object({ method: z.literal("store_credit"), amount: money.positive() }).strict(),
  z.object({ method: z.literal("due"), amount: money.positive() }).strict(),
  z.object({ method: z.literal("loyalty_points"), amount: money.positive(), points: money.positive() }).strict(),
]);
// Keep the existing serialized command field order stable for RC.32 retries.
const orderFields = {
  key,
  shiftId: id,
  items: z.array(paymentLine).min(1).max(100),
  delivery:saleInputV1.shape.delivery.unwrap().extend({zoneId:id,quotedFee:money}).strict().optional(),
  charges:z.array(saleChargeSchema.extend({amount:money.positive()}).strict()).max(20).optional(),
  discount: nativeDiscount.optional(),
  couponCode: nativeCoupon.optional(),
  customerId: id.nullable(),
  total: money.positive(),
  cash: money,
  ...installedPriceFields,
  commission: installedCommission.optional(),
};
const schema = z.union([
  z.object({ action: z.literal("status") }).strict(),
  z
    .object({
      action: z.literal("lookup"),
      invoice: z.string().trim().min(1).max(50),
    })
    .strict(),
  z.object({ action: z.literal("recover"), key, tenders: z.literal(true).optional(), commission:z.literal(true).optional() }).strict(),
  z
    .object({
      action: z.enum(["due", "card", "bangla_qr", "store_credit", "loyalty_points"]),
      points: z.number().positive().multipleOf(0.01).optional(),
      ...orderFields,
    })
    .strict(),
  z.object({
    action: z.literal("tenders"),
    ...orderFields,
    tenders: z.array(tender).max(4),
  }).strict(),
  pricePreviewSchema,
  z
    .object({
      action: z.literal("return"),
      ...change,
      ...returnLine.shape,
      ...reversal,
      refundMethod:saleRefundRequestSchema.shape.refundMethod,
      additional: z.array(returnLine).min(1).max(99).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("exchange"),
      ...change,
      ...exchangeSelection,
      refundMethod:z.enum(["cash","original_payment"]).optional(),
      collectionMethod:z.enum(["cash","card","bangla_qr"]).optional(),
      reference:z.string().trim().min(3).max(80).regex(/^[^\u0000-\u001f\u007f]+$/).optional(),
      externalConfirmed:z.literal(true).optional(),
      difference: z
        .number()
        .min(-99999999.99)
        .max(99999999.99)
        .multipleOf(0.01),
    })
    .strict(),
  z.object({ action: z.literal("void"), ...change }).strict(),
  z.object({ action:z.literal("previewExchange"), ...exchangeSelection }).strict(),
]);
type Actor = Awaited<ReturnType<typeof registerAccess>>;
type Command = z.infer<typeof schema>;
type Exchange = Extract<Command,{action:"exchange"|"previewExchange"}>;
type Reversal = Extract<Command,{saleId:number}>;
const deny = () =>
  new ForbiddenError(
    "Check your original cashier, branch and connected operation permissions.",
  );
const conflict = () =>
  new ConflictError(
    "Check the original reference and receipt before trying again.",
  );
const installed = async () =>
  !!(await pool.query("SELECT to_regclass('native_trade_operations') AS name"))
    .rows[0].name;
async function paymentCapabilities() {
  if (!env.nativeCustomerPayments && !env.nativeCash) return { customer: false, tenders: false };
  const row = (await pool.query(`
    SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid=to_regclass('native_trade_operations')
      AND conname='native_trade_customer_action_check' AND convalidated`)).rows[0];
  return {
    customer: env.nativeCustomerPayments && !!row,
    tenders: env.nativeCash && !!row?.definition.includes("'tenders'"),
  };
}
export async function tradeEnabled() {
  return (
    !env.syncEnabled &&
    (env.nativeDue ||
      env.nativeCard ||
      env.nativeQr ||
      env.nativeReturns ||
      env.nativeExchanges ||
      env.nativeVoids ||
      await paymentCapabilities().then(p => p.customer || p.tenders)) &&
    (await installed())
  );
}
export async function tradeRights(actor: Actor) {
  const { b, can, role, platform } = actor;
  const sell = can("pos.create_sale") && can("products.view");
  const manager = (role === "owner" || role === "manager") && can("sales.view");
  const caps = await paymentCapabilities();
  const tenders = sell && caps.tenders;
  const payments = sell && role === "owner" && can("customers.view") &&
    can("customers.view_ledger") && caps.customer;
  const program = payments && can("loyalty.view") ? await getLoyaltyProgram(b) : null;
  const redemption = program?.isActive && program.redeemValue > 0
    ? { rate: program.redeemValue, min: program.minRedemptionPoints, max: program.maxRedemptionPointsPerSale }
    : null;
  const exchange = env.nativeExchanges && manager && can("sales.return") && sell;
  const tracking = advancedEnabled() && can("inventory.view") &&
    (platform === "windows" ? env.windowsTracking : env.androidTracking);
  return {
    tenders,
    trackedTenders: tracking && tenders,
    gift_card: tenders && caps.customer,
    ...installedPriceRights(actor),
    store_credit: payments,
    loyalty_points: !!redemption,
    redemption,
    due: env.nativeDue && sell && can("customers.view"),
    split: env.nativeSplit,
    card: env.nativeCard && sell,
    bangla_qr: env.nativeQr && sell,
    return: env.nativeReturns && manager && can("sales.return"),
    exchange,
    reversalOptions:true,
    trackedExchange: exchange && tracking,
    trackedReturns: tracking && (exchange || (env.nativeReturns && manager && can("sales.return"))),
    exchangeCharges: exchange && advancedEnabled() && env.nativeDelivery && can("pos.view"),
    trackedPacks: tracking && sell,
    exchangePriceOverride: exchange && advancedEnabled() && pricingEnabled() && can("pricing.price_override"),
    trackedPriceOverride: tracking && sell && pricingEnabled() && can("pricing.price_override"),
    trackedExtras: tracking && sell && env.nativeDelivery && can("pos.view"),
    trackedVerifiedPayment: tracking && sell && (env.nativeCard || env.nativeQr),
    trackedCustomerPayment: tracking && (payments || (env.nativeDue && sell && can("customers.view"))),
    void: env.nativeVoids && manager && can("sales.void"),
  };
}
// Use the invoice's saved factor even if the catalog now sells another size.
// A fractional historical sale must remain returnable after a catalog edit.
const returnUnits = `
  i.quantity::float8 AS quantity, base.abbreviation AS "baseUnit", i.uom_conversion_id IS NULL AS loose,
  coalesce(p.tracking_type,'none') AS tracking,
  (i.uom_conversion_id IS NULL AND coalesce(p.tracking_type,'none')='none'
    AND (coalesce(v.sold_by_weight,false) OR i.quantity<>trunc(i.quantity))) AS weighted,
  CASE WHEN i.uom_conversion_id IS NOT NULL AND i.conversion_factor BETWEEN 1 AND 99999
    AND i.conversion_factor=trunc(i.conversion_factor) AND i.entered_quantity=trunc(i.entered_quantity)
    AND i.quantity=i.entered_quantity*i.conversion_factor
    THEN i.conversion_factor::int END AS "packFactor", pack.abbreviation AS "packUnit"`;
const returnTables = `FROM sale_items i
  JOIN product_variants v ON v.id=i.variant_id AND v.business_id=i.business_id
  JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
  LEFT JOIN units base ON base.id=p.unit_id AND base.business_id=i.business_id
  LEFT JOIN product_unit_conversions c ON c.id=i.uom_conversion_id AND c.business_id=i.business_id
  LEFT JOIN units pack ON pack.id=c.unit_id AND pack.business_id=i.business_id`;

type Rights = Awaited<ReturnType<typeof tradeRights>>;

// Only the sale engine sees a gift card code. Native receipts and audit rows
// contain the applied amounts, never a code or other bearer credential.
function validateTenders(cmd: Extract<Command, {action: "tenders"}>, allowed: Rights) {
  const { tenders, cash, total, customerId } = cmd;
  if (!tenders.length && !cmd.pricingReview)
    throw new BadRequestError("Review prices before taking a cash-only payment here.");
  if (new Set(tenders.map(row => row.method)).size !== tenders.length)
    throw new BadRequestError("Use each payment method only once.");
  if (tenders.length + Number(cash > 0) > 1 && !allowed.split) throw deny();
  if (tenders.some(row => !allowed[row.method])) throw deny();
  if (!customerId && tenders.some(row => row.method !== "gift_card"))
    throw new BadRequestError("Choose a customer for credit, points or due.");
  const sum = tenders.reduce((n, row) => n + Math.round(row.amount * 100), Math.round(cash * 100));
  if (sum !== Math.round(total * 100))
    throw new BadRequestError("The payment amounts must equal the reviewed total.");
}

// Re-read tender provenance under the invoice lock before settling. A prior
// exchange can supply replacement value but cannot create refundable cash.
async function reversalTerms(tx: Tx, actor: Actor, rights: Rights, saleId: number) {
  const {b,l} = actor;
  const {rows:[s]}=await tx.execute(sql`
    SELECT s.counter_delivery, s.exchange_of_sale_id, s.customer_id IS NOT NULL AS linked,
      s.fulfillment_status,s.delivery_fee::float8 AS fee,
      paid.cash::float8,paid.verified,
      (paid.unsupported OR paid.verified<>(SELECT count(*) FROM sale_payment_intents i
        WHERE i.business_id=s.business_id AND i.sale_id=s.id AND i.status='captured')) AS unsupported,
      paid.electronic>previous.electronic_out AS has_capture_balance,
      previous.any_return,previous.review,previous.cash_out::float8,previous.unlinked_exchange,
      (s.exchange_of_sale_id IS NULL AND
        s.final_total IS DISTINCT FROM paid.cash+paid.electronic+coalesce(s.due_amount,0)+previous.reduced)
        AS unallocated
    FROM sales s
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(p.amount) FILTER(WHERE p.payment_method='cash'),0) AS cash,
        coalesce(sum(p.amount) FILTER(WHERE p.payment_method<>'cash'),0) AS electronic,
        count(*) FILTER(WHERE p.payment_method<>'cash') AS verified,
        bool_or(p.payment_method<>'cash' AND (p.payment_method NOT IN ('card','bangla_qr') OR
          1<>(SELECT count(*) FROM sale_payment_intents i WHERE i.business_id=s.business_id
            AND i.sale_id=s.id AND i.status='captured' AND i.method=p.payment_method
            AND i.captured_sale_payment_id=p.id AND nullif(trim(i.provider_txn_id),'') IS NOT NULL
            AND i.amount=p.amount AND i.currency='BDT'))) AS unsupported
      FROM sale_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id
    ) paid
    CROSS JOIN LATERAL (
      SELECT count(*)>0 AS any_return,
        bool_or(legs.review OR legs.total IS DISTINCT FROM r.refund_total OR legs.reduced<>r.receivable_reduction) AS review,
        coalesce(sum(legs.reduced),0) AS reduced,
        bool_or(legs.unlinked_exchange) AS unlinked_exchange,
        coalesce(sum(legs.cash_out),0) AS cash_out,
        coalesce(sum(legs.electronic_out),0) AS electronic_out
      FROM sale_refunds r CROSS JOIN LATERAL (
        SELECT coalesce(sum(a.amount),0) AS total,
          coalesce(sum(a.amount) FILTER(WHERE a.kind='receivable'),0) AS reduced,
          sum(a.amount) FILTER(WHERE a.kind='cash') AS cash_out,
          sum(a.amount) FILTER(WHERE a.kind='electronic') AS electronic_out,
          bool_or(a.kind='exchange_credit' AND a.source_payment_id IS NULL) AS unlinked_exchange,
          bool_or(a.status<>'completed' OR a.kind IN ('store_credit','gift_card','loyalty')
            OR (a.kind='electronic' AND NOT EXISTS (
              SELECT 1 FROM sale_payment_intents i WHERE i.business_id=r.business_id
                AND i.sale_id=r.sale_id AND i.id=a.payment_intent_id AND i.status='captured'
                AND i.captured_sale_payment_id=a.source_payment_id))) AS review
        FROM sale_refund_allocations a WHERE a.business_id=r.business_id AND a.refund_id=r.id
      ) legs
      WHERE r.business_id=s.business_id AND r.sale_id=s.id
    ) previous
    WHERE s.business_id=${b} AND s.location_id=${l} AND s.id=${saleId}
      AND s.channel='pos' AND s.status='completed'`);
  if (!s) throw conflict();
  const availableCash=roundMoney(Number(s.cash)-Number(s.cash_out));
  const captures=Number(s.verified);
  const review = s.counter_delivery ? "delivery" : s.unsupported ? "tender" :
    s.review || s.unallocated || availableCash<0 || (s.exchange_of_sale_id && availableCash<=0 && !captures) ||
    (s.unlinked_exchange && captures) ? "allocation" : undefined;
  const refundMethods = review ? [] : [
    ...(!s.unlinked_exchange ? ["original_tenders"] : []),
    ...(availableCash>0 && !s.unlinked_exchange ? ["cash"] : []),
    ...(captures===1 && s.has_capture_balance ? ["original_payment"] : []),
    ...(rights.store_credit && s.linked && !s.unlinked_exchange && !s.exchange_of_sale_id && !captures && availableCash>0 ? ["store_credit"] : []),
  ];
  const collectionMethods = review || !rights.exchange ? [] :
    ["cash",...(rights.card ? ["card"] : []),...(rights.bangla_qr ? ["bangla_qr"] : [])];
  return {availableCash,options:{
    ...(review && {review}),
    ...(s.counter_delivery === true && {fulfillmentStatus:s.fulfillment_status, deliveryFee:Number(s.fee)}),
    canVoid:rights.void && !review && !s.exchange_of_sale_id && !captures && !s.any_return,
    refundMethods,collectionMethods,
  }};
}

async function lookup(actor: Actor, invoice: string, rights: Rights) {
  const {b,l}=actor;
  const {trackedReturns}=rights;
  const {
    rows: [sale],
  } = await pool.query(
    `SELECT s.id AS "saleId",s.invoice_number AS invoice,s.final_total::float8 total,s.due_amount::float8 due,
 NOT EXISTS(SELECT FROM sale_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id AND p.payment_method<>'cash') AS "cashOnly"
 FROM sales s WHERE business_id=$1 AND location_id=$2 AND invoice_number=$3 AND status='completed' AND channel='pos'`,
    [b, l, invoice],
  );
  if (!sale)
    throw new BadRequestError(
      "Enter a completed counter invoice from this branch.",
    );
  const {options}=await db.transaction(tx=>reversalTerms(tx,actor,rights,sale.saleId));
  if (options.review) return {...sale,...options,lines:[],multiLine:false};
  const { rows: lines } = await pool.query(
    `SELECT i.id AS "saleItemId",p.name,v.sku,${returnUnits},
 CASE WHEN $3 AND p.tracking_type='serial' THEN
  (SELECT coalesce(json_agg(json_build_object('id',sn.id,'code',sn.serial_number) ORDER BY sn.id),'[]')
   FROM serial_numbers sn WHERE sn.business_id=i.business_id AND sn.sale_item_id=i.id
     AND sn.variant_id=i.variant_id AND sn.status='sold') END AS "returnSerials",
 (i.quantity-coalesce((SELECT sum(r.quantity) FROM sale_refund_items r WHERE r.business_id=i.business_id AND r.sale_item_id=i.id),0))::float8 AS remaining
 ${returnTables} WHERE i.business_id=$1 AND i.sale_id=$2 ORDER BY i.id`,
    [b, sale.saleId,trackedReturns],
  );
  const advanced=advancedEnabled();
  return { ...sale,...options, multiLine:advanced, lines:lines.map(({tracking,returnSerials,loose,...line})=>{
    const trackedPack=trackedReturns && tracking!=="none" && !!line.packFactor;
    const serials=trackedReturns && tracking==="serial" && (loose || trackedPack) && returnSerials;
    return {...line,weighted:advanced && line.weighted,
      canExchangePart:advanced && (tracking==="none" || trackedPack || !!serials),
      packFactor:advanced && (tracking==="none" || trackedPack) ? line.packFactor : null,
      ...(serials && {returnSerials:serials})};
  }) };
}

type Saved = {
  key: string;
  action: string;
  shiftId: number | null;
  commission?: z.infer<typeof installedCommission>;
  refundId?: number;
  electronic?: number;
  transactionId?: string;
  providerAmount?: number;
};
class Recorded {
  constructor(readonly value: Saved) {}
}
async function readReceipt({ b, l, t, u }: Actor, r: Saved, recheck: boolean) {
  if (r.action === "card" || r.action === "bangla_qr") {
    const original = await getCardCheckout(b, l, r.key);
    if (
      original.terminalId !== t ||
      original.cashierId !== u ||
      original.payload.nativeShift !== r.shiftId ||
      original.transactionId !== r.transactionId ||
      original.paymentMethod !== r.action ||
      original.amount !== r.providerAmount
    )
      throw conflict();
    const c = recheck ? await reconcileCardCheckout(original) : original;
    const active =
      c.status === "pending" &&
      !!c.holdExpiresAt &&
      c.holdExpiresAt.getTime() > Date.now();
    const sale = c.saleId
      ? (
          await pool.query(
            'SELECT id AS "saleId",invoice_number AS invoice FROM sales WHERE id=$1 AND business_id=$2 AND location_id=$3',
            [c.saleId, b, l],
          )
        ).rows[0]
      : null;
    return {
      ...r,
      ...sale,
      status: c.status,
      ...(active && { code: c.qrPayload ?? c.gatewayUrl }),
    };
  }
  if (r.refundId && r.electronic) {
    const payout = await getRefundPayoutStatus(b, r.refundId);
    return { ...r, status: payout?.paid ? "completed" : "review" };
  }
  return { ...r, status: r.action === "cancelled" ? "cancelled" : "completed" };
}

export async function lockRedemption(tx:Tx,b:number,amount:number,points?:number,exactValue = false) {
  const {rows:[program]}=await tx.execute(sql`
    SELECT redeem_value FROM loyalty_programs
    WHERE business_id=${b} AND is_active AND redeem_value>0 FOR SHARE`);
  if(!program || !points || roundMoney(amount/Number(program.redeem_value))!==points ||
      (exactValue && roundMoney(points*Number(program.redeem_value))!==amount))
    throw new ConflictError("Loyalty rate changed. Review the points before paying.");
}

export async function verifiedMethods(b:number,allowed:{card:boolean;bangla_qr:boolean}){
  if(!allowed.card && !allowed.bangla_qr) return {card:false,bangla_qr:false};
  const provider=await resolveIntentProvider(b,"sslcommerz");
  return {
    card:allowed.card && !("error" in provider) && !!provider.posHostedCard,
    bangla_qr:allowed.bangla_qr && !("error" in provider) && !!provider.posBanglaQr,
  };
}

async function lockReversal(tx: Tx, actor: Actor, allowed: Rights, cmd: Reversal) {
  const {b,l}=actor;
  const {rows:[sale]}=await tx.execute(sql`SELECT id FROM sales WHERE business_id=${b} AND location_id=${l}
    AND id=${cmd.saleId} AND invoice_number=${cmd.invoice}
    AND channel='pos' AND status='completed' FOR UPDATE`);
  if(!sale) throw conflict();
  const {options,availableCash}=await reversalTerms(tx,actor,allowed,cmd.saleId);
  if (options.review==="delivery")
    throw new ConflictError("Use Orders & Delivery to review fulfillment, courier returns and delivery fees.");
  if (options.review)
    throw new ConflictError("Ask a manager to reconcile this invoice's tenders and exchange credit on the web POS.");
  if (cmd.action==="void") {
    if(!options.canVoid) throw new ConflictError("Check prior refunds, replacements and non-cash tenders before voiding.");
    return availableCash;
  }
  if(cmd.category==="damaged" && (cmd.disposition??"restock")==="restock")
    throw new BadRequestError("Send damaged items to inspection or damaged inventory.");
  if(cmd.action==="exchange" && cmd.collectionMethod && !options.collectionMethods.includes(cmd.collectionMethod)) throw deny();
  const method=cmd.action==="return" ? cmd.refundMethod??"original_tenders"
    :cmd.action==="exchange" && cmd.difference<0 ? cmd.refundMethod??"cash" : undefined;
  if(method && !options.refundMethods.includes(method)) {
    if(method==="store_credit" && !allowed.store_credit) throw deny();
    throw new ConflictError("Review the original tender and any prior exchange credit with a manager on the web POS.");
  }
  if (cmd.additional && !advancedEnabled()) throw deny();
  const ids = [cmd.saleItemId, ...(cmd.action === "return"
    ? cmd.additional?.map(i => i.saleItemId) ?? []
    : cmd.additional ?? [])];
  if (new Set(ids).size !== ids.length)
    throw new BadRequestError("Select each invoice line only once.");
  // Verify the selected stock before returning any goods. A serial on
  // the original invoice cannot be its own in-stock replacement.
  if (cmd.action !== "return") {
    for (const item of cmd.replacements) {
      if (!item.batchId && !item.serialNumbers) continue;
      if (!allowed.trackedExchange) throw deny();
      const {uomConversionId, trackedPackSize, ...stock} = item;
      if (cmd.replacements.filter(r => r.variantId === item.variantId).length !== 1)
        throw new BadRequestError("Use a single line per tracked replacement.");
      const selection = {...stock, uomConversionId:uomConversionId??undefined, conversionFactor:trackedPackSize};
      await resolvePack(tx,b,selection);
      await resolveSelection(actor, selection, item.batchId ? "batch" : "serial", tx);
    }
  }
  if (cmd.action !== "return" && cmd.partial) {
    const parts = cmd.partial.map(p => p.saleItemId);
    if (new Set(parts).size !== parts.length || parts.some(id => !ids.includes(id)))
      throw new BadRequestError("Check the invoice lines selected for partial exchange.");
  }
  const special = cmd.action !== "return" ? cmd.partial ?? [] : [cmd, ...cmd.additional ?? []];
  if (special.length) {
    if (!advancedEnabled() && (cmd.action!=="return" ||
        special.some(i=>i.packFactor || i.serialIds || !Number.isInteger(i.quantity)))) throw deny();
    const lines = (await tx.execute(sql`SELECT i.id, i.variant_id, ${sql.raw(returnUnits)} ${sql.raw(returnTables)}
      WHERE i.business_id=${b} AND i.sale_id=${cmd.saleId}
        AND i.id IN (${sql.join(special.map(i => sql`${i.saleItemId}`), sql`,`)})
      ORDER BY i.id FOR SHARE OF i,v,p`)).rows;
    for (const i of special) {
      const line = lines.find(row => row.id === i.saleItemId);
      if (!line || (cmd.action !== "return" && line.tracking!=="none" && !line.packFactor && !(line.loose && line.tracking==="serial")) ||
          (i.serialIds && (line.tracking!=="serial" || (!line.loose && !line.packFactor) || i.serialIds.length!==i.quantity)) ||
          (i.packFactor ? i.packFactor !== line.packFactor || i.quantity % i.packFactor !== 0
            : !Number.isInteger(i.quantity) && !line.weighted))
        throw new BadRequestError("Check the original selling unit and return quantity.");
      if (line.tracking!=="none" && (line.packFactor || line.tracking==="serial") &&
          (i.quantity!==Number(line.quantity) || i.serialIds || i.packFactor)) {
        if(!allowed.trackedReturns) throw deny();
        if(line.tracking==="serial" && i.quantity!==Number(line.quantity) && !i.serialIds)
          throw new BadRequestError("Select each serial being returned.");
        if(i.serialIds){
          const actualSerials=await tx.execute(sql`SELECT id FROM serial_numbers
            WHERE business_id=${b} AND sale_item_id=${i.saleItemId} AND status='sold'
              AND variant_id=${line.variant_id} AND id IN (${sql.join(i.serialIds.map(id=>sql`${id}`),sql`,`)})
            ORDER BY id FOR UPDATE`);
          if(actualSerials.rows.length!==i.quantity)
            throw new ConflictError("Select only serial numbers still sold on this invoice line.");
        }
      }
    }
  }
  return availableCash;
}

function exchangePayload(cmd:Exchange,actor:Actor,allowed:Rights):ExchangePayload {
  const {can}=actor;
  checkPricing({...cmd,items:cmd.replacements},can("pos.apply_discount"));
  checkInstalledLines(cmd.replacements, can("pricing.price_override"));
  if (cmd.charges && !allowed.exchangeCharges) throw deny();
  const adjusted = cmd.charges || cmd.partial || cmd.discount || cmd.couponCode ||
    cmd.replacements.some(i => i.priceOverride || i.discount || i.batchId || i.serialNumbers || !Number.isInteger(i.quantity));
  if (adjusted && (!cmd.reviewedTotal || cmd.customerId === undefined ||
      (cmd.customerId && !can("customers.view"))))
    throw new BadRequestError("Review the replacement basket and customer first.");
  const selection:ExchangePayload = {
    returns: [cmd.saleItemId, ...cmd.additional ?? []].map(saleItemId => {
      const part = cmd.partial?.find(p => p.saleItemId === saleItemId);
      return part ? {saleItemId, quantity:part.quantity,...(part.serialIds && {serialIds:part.serialIds})} : {saleItemId};
    }),
    replacements: cmd.replacements,
    ...(cmd.charges && {charges:cmd.charges}),
    ...(cmd.reviewedTotal && {reviewedTotal:cmd.reviewedTotal,customerId:cmd.customerId ?? null}),
    ...(cmd.discount && {discount:cmd.discount}),
    ...(cmd.couponCode && {couponCode:cmd.couponCode}),
    disposition: cmd.disposition??"restock",
    reason: cmd.category??"customer_request",
  };
  if(cmd.action==="previewExchange") return selection;
  const method=cmd.collectionMethod??"cash";
  const external=method!=="cash";
  if((cmd.difference<=0 && cmd.collectionMethod) || (cmd.difference>=0 && cmd.refundMethod) ||
    (external ? !cmd.externalConfirmed || !cmd.reference : cmd.reference || cmd.externalConfirmed))
    throw new BadRequestError("Confirm the exact settlement direction and the external payment reference.");
  // A supervisor records an already collected external tender. It never
  // creates a provider capture or authorizes an automatic electronic refund.
  return {...selection,notes:cmd.reason,idempotencyKey:cmd.key,
    ...(cmd.difference<0 && {refundMethod:cmd.refundMethod??"cash"}),
    additionalPayments:cmd.difference>0 ? [{method,amount:cmd.difference,
      ...(external?{reference:cmd.reference}:{tendered:cmd.difference})}] : [],
  };
}

async function checkProducts(b:number,items:readonly {variantId:number}[],tracked:boolean) {
  const ids=[...new Set(items.map(row=>row.variantId))];
  const valid=await pool.query(
    `SELECT v.id FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
     WHERE v.business_id=$1 AND v.id=ANY($2::int[]) AND p.status='active' AND v.status='active'
       AND (coalesce(p.tracking_type,'none')='none' OR $3::boolean)`,
    [b,ids,tracked],
  );
  if(valid.rowCount!==ids.length)
    throw new BadRequestError("Check active counter items and stock selection access.");
}

async function checkPending(tx:Tx,b:number,shiftId:number){
  if((await tx.execute(sql`SELECT 1 FROM pos_card_checkouts
    WHERE business_id=${b} AND status IN ('pending','review')
    AND payload->>'nativeShift'=${String(shiftId)} LIMIT 1`)).rowCount)
    throw new ConflictError("Check the pending verified payment first.");
}

export async function tradeOperation(
  header: string | undefined,
  body: unknown,
) {
  const actor = await registerAccess(header, true);
  if (!(await installed())) throw deny();
  const { b, l, t, u, owner, can } = actor;
  const cmd = schema.parse(body),
    allowed = await tradeRights(actor);
  if (cmd.action === "status") {
    return {...allowed,...await verifiedMethods(b,allowed),...await commissionChoices(actor)};
  }
  if (cmd.action === "previewPricing") return previewInstalledPricing(cmd, actor);
  if (cmd.action === "lookup") {
    if (!allowed.return && !allowed.exchange && !allowed.void) throw deny();
    return lookup(actor, cmd.invoice, allowed);
  }
  if (cmd.action==="previewExchange") {
    if (!allowed.exchange) throw deny();
    await checkProducts(b,cmd.replacements,allowed.trackedExchange);
    const payload=exchangePayload(cmd,actor,allowed);
    try {
      await createSaleExchange(b,cmd.saleId,u,payload,t,[l],{
        previewExchange:true,
        async lock(tx){
          await ownShift(tx,actor,cmd.shiftId);
          await checkPending(tx,b,cmd.shiftId);
          await lockReversal(tx,actor,allowed,cmd);
        },
        async commit(){throw conflict();},
      });
    } catch(error) {
      if (error instanceof ExchangePreview) return error.result;
      throw error;
    }
    throw conflict();
  }
  const hash = createHmac("sha256", env.jwtSecret)
    .update(JSON.stringify({ ...cmd, pin: undefined, pricingPin: undefined, pricingReason: undefined }))
    .digest("hex");
  const load = async (tx: Tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${cmd.key},112))`,
    );
    const {
      rows: [row],
    } = await tx.execute(
      sql`SELECT owner_hash,request_hash,receipt FROM native_trade_operations WHERE op=${cmd.key}`,
    );
    if (
      row &&
      (row.owner_hash !== owner ||
        (cmd.action !== "recover" && row.request_hash !== hash))
    )
      throw conflict();
    return row?.receipt as Saved | undefined;
  };
  const save = async (tx: Tx, values: Record<string, unknown>): Promise<Saved> => {
    const action = cmd.action === "recover" ? "cancelled" : cmd.action;
    const shiftId = cmd.action === "recover" ? null : cmd.shiftId;
    const receipt = { key: cmd.key, action, shiftId, ...values };
    await tx.execute(sql`INSERT INTO native_trade_operations(op,business_id,location_id,terminal_id,user_id,shift_id,owner_hash,request_hash,action,receipt)
  VALUES(${cmd.key},${b},${l},${t},${u},${shiftId},${owner},${hash},${action},${JSON.stringify(receipt)}::jsonb)`);
    await recordAuditInTx(tx, {
      businessId: b,
      locationId: l,
      actorUserId: u,
      action: "sale.native_" + action,
      requestId: cmd.key,
      entityType: "register_session",
      entityId: shiftId,
      metadata: { terminalId: t, ...receipt },
    });
    return receipt;
  };
  // Resolve against the original UUID even after rollout switches are disabled.
  // The same lock in the posting transaction fences requests still in transit.
  const prior = await db.transaction(
    async (tx) =>
      (await load(tx)) ?? (cmd.action === "recover" ? save(tx, {}) : undefined),
  );
  // Older readers cannot compare tender allocations or clear a paid basket
  // for this action. Leave the journal pending until a capable reader checks it.
  if (prior?.action === "tenders" && cmd.action === "recover" && !cmd.tenders)
    throw new ConflictError("Recover this split payment with an updated register.");
  if (prior?.commission && cmd.action === "recover" && !cmd.commission)
    throw new ConflictError("Recover this salesperson assignment with an updated register.");
  if (prior) return readReceipt(actor, prior, cmd.action === "recover");
  if (cmd.action === "recover" || !allowed[cmd.action]) throw deny();
  let availableCash=0;
  const operation: TradeOperation = {
    async lock(tx) {
      const replay = await load(tx);
      if (replay) throw new Recorded(replay);
      await ownShift(tx, actor, cmd.shiftId);
      if (cmd.action === "loyalty_points") {
        await lockRedemption(tx,b,roundMoney(cmd.total-cmd.cash),cmd.points);
      }
      if (cmd.action === "tenders") {
        const points = cmd.tenders.find(row => row.method === "loyalty_points");
        if (points) await lockRedemption(tx, b, points.amount, points.points, true);
      }
      await checkPending(tx,b,cmd.shiftId);
      if ("saleId" in cmd) availableCash=await lockReversal(tx,actor,allowed,cmd);
    },
    async commit(tx, values) {
      if (cmd.action === "exchange" && values.difference !== cmd.difference)
        throw new ConflictError(
          "The exchange difference changed. Check the replacement and original invoice.",
        );
      if (cmd.action==="return" || cmd.action==="exchange") {
        if (roundMoney(Number(values.cashOut??0)+Number(values.storeCredit??0))>availableCash)
          throw new ConflictError("Review the remaining tenders and prior exchange credit with a manager on the web POS.");
        values.category=cmd.category??"customer_request";
        values.disposition=cmd.disposition??"restock";
      }
      if (cmd.action === "void") {
        const {
          rows: [paid],
        } = await tx.execute(
          sql`SELECT s.due_amount::float8 AS credit, coalesce(sum(p.amount),0)::float8 AS amount
            FROM sales s LEFT JOIN sale_payments p ON p.business_id=s.business_id AND p.sale_id=s.id AND p.payment_method='cash'
            WHERE s.business_id=${b} AND s.id=${cmd.saleId} GROUP BY s.id`,
        );
        if (!paid) throw conflict();
        // Cancelled sales retain their historical due for reporting, but no
        // longer contribute to the customer's outstanding balance.
        values.cashOut = paid.amount;
        values.receivableReduction = paid.credit ?? 0;
      }
      if (cmd.action === "store_credit" || cmd.action === "loyalty_points") {
        if (values.due !== 0) throw conflict();
        values.redeemed = roundMoney(cmd.total - cmd.cash);
        if (cmd.action === "loyalty_points") values.points = cmd.points;
      }
      if (cmd.action === "tenders") {
        const due = cmd.tenders.find(row => row.method === "due")?.amount ?? 0;
        if (values.due !== due) throw conflict();
        values.tenders = cmd.tenders.map(({ method, amount, ...details }) => ({
          method, amount, ...("points" in details && {points: details.points}),
        }));
      }
      if ("items" in cmd && cmd.commission) values.commission = cmd.commission;
      await save(tx, {
        ...("saleId" in cmd
          ? { saleId: cmd.saleId, invoice: cmd.invoice }
          : { total: cmd.total, cash: cmd.cash }),
        ...values,
      });
    },
  };
  try {
    const items =
      "items" in cmd
        ? cmd.items
        : "replacements" in cmd
          ? cmd.replacements
          : [];
    const trackedPayment = "items" in cmd && cmd.items.some(i => i.batchId || i.serialNumbers);
    if (trackedPayment) {
      const verified = cmd.action === "card" || cmd.action === "bangla_qr";
      if (!(verified ? allowed.trackedVerifiedPayment :
        cmd.action === "tenders" ? allowed.trackedTenders : allowed.trackedCustomerPayment)) throw deny();
      if ((cmd.delivery || cmd.charges?.length) && !allowed.trackedExtras) throw deny();
      if (cmd.items.some(i => i.priceOverride) && !allowed.trackedPriceOverride) throw deny();
    }
    if (items.length) await checkProducts(b,items,trackedPayment || (cmd.action==="exchange" && allowed.trackedExchange));
    if ("items" in cmd) {
      checkPricing(cmd,can("pos.apply_discount"));
      checkInstalledLines(cmd.items,can("pricing.price_override"));
      if((cmd.delivery || cmd.charges?.length) &&
         (!advancedEnabled() || !env.nativeDelivery || !can("pos.view") || !can("products.view")))
        throw deny();

      if (cmd.customerId && !can("customers.view")) throw deny();
      if ((cmd.action === "card" || cmd.action === "bangla_qr") &&
        Object.keys(installedPriceFields).some(field => Object.hasOwn(cmd, field)))
        throw new BadRequestError("Complete this price review with a non-provider payment.");
      if (cmd.action === "tenders") validateTenders(cmd, allowed);
      else if (
        cmd.cash >= cmd.total ||
        (cmd.cash > 0 && !allowed.split) ||
        (["due", "store_credit", "loyalty_points"].includes(cmd.action) && !cmd.customerId) ||
        ((cmd.action === "loyalty_points") !== (cmd.points !== undefined))
      )
        throw new BadRequestError(
          "Check the cash portion, customer and payment method.",
        );
      await checkCommission(actor,cmd.items.length,cmd.commission);
      const noncash = cmd.action === "tenders"
        ? cmd.tenders.map(row => ({
            method: row.method, amount: row.amount,
            ...(row.method === "gift_card" && {reference: row.code}),
          }))
        : [{ method: cmd.action, amount: roundMoney(cmd.total - cmd.cash) }];
      const data = createSalePayloadSchema.parse({
        customerId: cmd.customerId,
        ...(cmd.delivery && {delivery:cmd.delivery}),
        ...(cmd.charges?.length && {charges:cmd.charges}),
        idempotencyKey: cmd.key,
        saleDate: new Date().toISOString(),
        ...(cmd.commission?.shares && {commissionSplit:cmd.commission.shares}),
        items: cmd.items.map((i,index) => ({
          ...i, unitPrice: 0, discount: i.discount ?? null,
          ...(cmd.commission?.lines?.[index] && {salespersonUserId:cmd.commission.lines[index]}),
        })),
        discount: cmd.discount ?? null,
        ...(cmd.couponCode && {couponCode:cmd.couponCode}),
        vatPercent: 0,
        reviewedTotal: cmd.total,
        payments: [
          ...noncash,
          ...(cmd.cash
            ? [{ method: "cash", amount: cmd.cash, tendered: cmd.cash }]
            : []),
        ],
      });
      if (cmd.action !== "card" && cmd.action !== "bangla_qr") {
        await applyInstalledPricing(cmd, actor, data, installedReview => createSale(b, l, u, data, t, {
          installedReview,
          desktopShift: cmd.shiftId,
          installedOverride:can("pricing.price_override"),
          nativeCredit: operation,
          trackedCustomerPayment: trackedPayment,
        }));
      } else
        await startCardCheckout({
          businessId: b,
          locationId: l,
          cashierId: u,
          terminalId: t,
          checkoutId: cmd.key,
          origin: env.corsOrigins[0] ?? env.backendUrl,
          paymentMethod: cmd.action,
          payload: data,
          allowBelowMinimum: false,
          native: { operation, shiftId: cmd.shiftId, cash: cmd.cash, canOverride: can("pricing.price_override") },
        });
    } else {
      const exchange=cmd.action==="exchange"?exchangePayload(cmd,actor,allowed):undefined;
      const { token } = await verifyPinAndMintApproval(b, u, {
        pin: cmd.pin,
        opType: cmd.action === "void" ? "sale.cancel" : "sale.refund",
        entityType: "sale",
        entityId: cmd.saleId,
        hasRequiredPermission: allowed[cmd.action],
        reason: cmd.reason,
        allowedLocationIds: [l],
        locationId: l,
        ...(exchange && { payload: { exchange } }),
      });
      if (cmd.action === "void")
        await cancelSale(
          b,
          cmd.saleId,
          l,
          u,
          { reason: cmd.reason, approvalToken: token },
          t,
          operation,
        );
      else if (cmd.action === "return")
        await createMultipleRefunds(
          b,
          cmd.saleId,
          {
            reason: cmd.category??"customer_request",
            notes: cmd.reason,
            disposition: cmd.disposition??"restock",
            refundMethod: cmd.refundMethod??"original_tenders",
            quantities: [cmd, ...cmd.additional ?? []].map(({ saleItemId, quantity }) => ({ saleItemId, quantity })),
            serialIds: [cmd, ...cmd.additional ?? []].flatMap(({saleItemId,serialIds})=>serialIds?[{saleItemId,serialIds}]:[]),
            idempotencyKey: cmd.key,
            approvalToken: token,
          },
          u,
          undefined,
          [l],
          t,
          undefined,
          operation,
        );
      else if (exchange)
        await createSaleExchange(
          b,
          cmd.saleId,
          u,
          { ...exchange, approvalToken: token },
          t,
          [l],
          operation,
        );
    }
  } catch (error) {
    if (error instanceof Recorded)
      return readReceipt(actor, error.value, false);
    // A provider or post-commit notification can fail after the receipt exists.
    const committed = await db.transaction(load);
    if (committed) return readReceipt(actor, committed, false);
    throw error;
  }
  const saved = await db.transaction(load);
  if (!saved) throw conflict();
  return readReceipt(actor, saved, false);
}

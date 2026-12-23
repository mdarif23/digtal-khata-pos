import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { saleInputV1, saleChargeSchema } from "@ezpos/contracts";
import { advancedEnabled, pricingEnabled, checkInstalledLines, nativeQuantity, checkPricing, nativeCoupon, nativeDiscount } from "./registerPricing.js";
import { basketLines, resolvePack, resolveSelection } from "./advancedBaskets.js";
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
  createSale,
  createMultipleRefunds,
  cancelSale,
  createSaleExchange,
  type TradeOperation,
  type ExchangePayload,
} from "../sales/sales.service.js";
import { getRefundPayoutStatus } from "../sales/refundAllocations.service.js";
import { createSalePayloadSchema } from "../sales/schemas/sales.schema.js";
import {
  getCardCheckout,
  startCardCheckout,
  reconcileCardCheckout,
} from "../sales/posCardCheckout.service.js";
import { resolveIntentProvider } from "../../services/payments/saleProviders.js";

const id = z.number().int().positive().max(2147483647),
  key = z.uuid();
const money = z.number().min(0).max(99999999.99).multipleOf(0.01);
const paymentLine = basketLines.element.extend({ uomConversionId: id.nullable(), trackedPackSize:id.optional() })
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
const schema = z.union([
  z.object({ action: z.literal("status") }).strict(),
  z
    .object({
      action: z.literal("lookup"),
      invoice: z.string().trim().min(1).max(50),
    })
    .strict(),
  z.object({ action: z.literal("recover"), key }).strict(),
  z
    .object({
      action: z.enum(["due", "card", "bangla_qr", "store_credit", "loyalty_points"]),
      points: z.number().positive().multipleOf(0.01).optional(),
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
    })
    .strict(),
  z
    .object({
      action: z.literal("return"),
      ...change,
      ...returnLine.shape,
      additional: z.array(returnLine).min(1).max(99).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("exchange"),
      ...change,
      saleItemId: id,
      additional: z.array(id).min(1).max(99).optional(),
      partial: z.array(returnLine).min(1).max(100).optional(),
      replacements: z.array(paymentLine).min(1).max(100),
      charges:z.array(saleChargeSchema.extend({amount:money.positive()}).strict()).min(1).max(20).optional(),
      discount: nativeDiscount.optional(),
      couponCode: nativeCoupon.optional(),
      reviewedTotal: money.positive().optional(),
      customerId: id.nullable().optional(),
      difference: z
        .number()
        .min(-99999999.99)
        .max(99999999.99)
        .multipleOf(0.01),
    })
    .strict(),
  z.object({ action: z.literal("void"), ...change }).strict(),
]);
type Actor = Awaited<ReturnType<typeof registerAccess>>;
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
async function customerPaymentsReady() {
  return env.nativeCustomerPayments && !!(await pool.query(
    "SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('native_trade_operations') AND conname='native_trade_customer_action_check' AND convalidated",
  )).rowCount;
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
      await customerPaymentsReady()) &&
    (await installed())
  );
}
export async function tradeRights({ b, can, role, platform }: Actor) {
  const sell = can("pos.create_sale") && can("products.view");
  const manager = (role === "owner" || role === "manager") && can("sales.view");
  const payments = sell && role === "owner" && can("customers.view") &&
    can("customers.view_ledger") && await customerPaymentsReady();
  const program = payments && can("loyalty.view") ? await getLoyaltyProgram(b) : null;
  const redemption = program?.isActive && program.redeemValue > 0
    ? { rate: program.redeemValue, min: program.minRedemptionPoints, max: program.maxRedemptionPointsPerSale }
    : null;
  const exchange = env.nativeExchanges && manager && can("sales.return") && sell;
  const tracking = advancedEnabled() && can("inventory.view") &&
    (platform === "windows" ? env.windowsTracking : env.androidTracking);
  return {
    store_credit: payments,
    loyalty_points: !!redemption,
    redemption,
    due: env.nativeDue && sell && can("customers.view"),
    split: env.nativeSplit,
    card: env.nativeCard && sell,
    bangla_qr: env.nativeQr && sell,
    return: env.nativeReturns && manager && can("sales.return"),
    exchange,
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
  i.quantity::float8 AS quantity, base.abbreviation AS "baseUnit",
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

async function lookup({ b, l }: Actor, invoice: string, trackedReturns:boolean) {
  const {
    rows: [sale],
  } = await pool.query(
    `SELECT s.id AS "saleId",s.invoice_number AS invoice,s.final_total::float8 total,s.due_amount::float8 due,
 NOT EXISTS(SELECT FROM sale_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id AND p.payment_method<>'cash') AS "cashOnly"
 FROM sales s WHERE business_id=$1 AND location_id=$2 AND invoice_number=$3 AND status='completed' AND channel='pos' AND NOT counter_delivery`,
    [b, l, invoice],
  );
  if (!sale)
    throw new BadRequestError(
      "Enter a completed counter invoice from this branch.",
    );
  const { rows: lines } = await pool.query(
    `SELECT i.id AS "saleItemId",p.name,v.sku,${returnUnits},
 CASE WHEN $3 AND p.tracking_type='serial' AND i.uom_conversion_id IS NOT NULL THEN
  (SELECT coalesce(json_agg(json_build_object('id',sn.id,'code',sn.serial_number) ORDER BY sn.id),'[]')
   FROM serial_numbers sn WHERE sn.business_id=i.business_id AND sn.sale_item_id=i.id
     AND sn.variant_id=i.variant_id AND sn.status='sold') END AS "returnSerials",
 (i.quantity-coalesce((SELECT sum(r.quantity) FROM sale_refund_items r WHERE r.business_id=i.business_id AND r.sale_item_id=i.id),0))::float8 AS remaining
 ${returnTables} WHERE i.business_id=$1 AND i.sale_id=$2 ORDER BY i.id`,
    [b, sale.saleId,trackedReturns],
  );
  const advanced=advancedEnabled();
  return { ...sale, multiLine:advanced, lines:lines.map(({tracking,returnSerials,...line})=>{
    const trackedPack=trackedReturns && tracking!=="none" && !!line.packFactor;
    return {...line,weighted:advanced && line.weighted,
      canExchangePart:advanced && (tracking==="none" || trackedPack),
      packFactor:advanced && (tracking==="none" || trackedPack) ? line.packFactor : null,
      ...(trackedPack && returnSerials && {returnSerials})};
  }) };
}
type Saved = {
  key: string;
  action: string;
  shiftId: number | null;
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

export async function lockRedemption(tx:Tx,b:number,amount:number,points?:number) {
  const {rows:[program]}=await tx.execute(sql`
    SELECT redeem_value FROM loyalty_programs
    WHERE business_id=${b} AND is_active AND redeem_value>0 FOR SHARE`);
  if(!program || !points || roundMoney(amount/Number(program.redeem_value))!==points)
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
    return {...allowed,...await verifiedMethods(b,allowed)};
  }
  if (cmd.action === "lookup") {
    if (!allowed.return && !allowed.exchange && !allowed.void) throw deny();
    return lookup(actor, cmd.invoice, allowed.trackedReturns);
  }
  const hash = createHmac("sha256", env.jwtSecret)
    .update(JSON.stringify({ ...cmd, pin: undefined }))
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
  const save = async (tx: Tx, values: Record<string, unknown>) => {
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
  if (prior) return readReceipt(actor, prior, cmd.action === "recover");
  if (cmd.action === "recover" || !allowed[cmd.action]) throw deny();
  const operation: TradeOperation = {
    async lock(tx) {
      const replay = await load(tx);
      if (replay) throw new Recorded(replay);
      await ownShift(tx, actor, cmd.shiftId);
      if (cmd.action === "loyalty_points") {
        await lockRedemption(tx,b,roundMoney(cmd.total-cmd.cash),cmd.points);
      }
      if (
        (
          await tx.execute(sql`SELECT 1 FROM pos_card_checkouts
        WHERE business_id=${b} AND status IN ('pending','review')
          AND payload->>'nativeShift'=${String(cmd.shiftId)} LIMIT 1`)
        ).rowCount
      )
        throw new ConflictError("Check the pending verified payment first.");
      if ("saleId" in cmd) {
        const {
          rows: [s],
        } =
          await tx.execute(sql`SELECT id FROM sales WHERE business_id=${b} AND location_id=${l} AND id=${cmd.saleId} AND invoice_number=${cmd.invoice}
        AND channel='pos' AND NOT counter_delivery AND status='completed' FOR UPDATE`);
        if (!s) throw conflict();
        if (cmd.action === "return" || cmd.action === "exchange") {
          if (cmd.additional && !advancedEnabled()) throw deny();
          const ids = [cmd.saleItemId, ...(cmd.action === "return"
            ? cmd.additional?.map(i => i.saleItemId) ?? []
            : cmd.additional ?? [])];
          if (new Set(ids).size !== ids.length)
            throw new BadRequestError("Select each invoice line only once.");
          // Verify the selected stock before returning any goods. A serial on
          // the original invoice cannot be its own in-stock replacement.
          if (cmd.action === "exchange") {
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
          if (cmd.action === "exchange" && cmd.partial) {
            const parts = cmd.partial.map(p => p.saleItemId);
            if (new Set(parts).size !== parts.length || parts.some(id => !ids.includes(id)))
              throw new BadRequestError("Check the invoice lines selected for partial exchange.");
          }
          const special = cmd.action === "exchange" ? cmd.partial ?? [] : [cmd, ...cmd.additional ?? []];
          if (special.length) {
            if (!advancedEnabled() && (cmd.action==="exchange" ||
                special.some(i=>i.packFactor || i.serialIds || !Number.isInteger(i.quantity)))) throw deny();
            const lines = (await tx.execute(sql`SELECT i.id, ${sql.raw(returnUnits)} ${sql.raw(returnTables)}
              WHERE i.business_id=${b} AND i.sale_id=${cmd.saleId}
                AND i.id IN (${sql.join(special.map(i => sql`${i.saleItemId}`), sql`,`)})
              ORDER BY i.id FOR SHARE OF i,v,p`)).rows;
            for (const i of special) {
              const line = lines.find(row => row.id === i.saleItemId);
              if (!line || (cmd.action === "exchange" && line.tracking!=="none" && !line.packFactor) ||
                  (i.serialIds && (line.tracking!=="serial" || !line.packFactor || i.serialIds.length!==i.quantity)) ||
                  (i.packFactor ? i.packFactor !== line.packFactor || i.quantity % i.packFactor !== 0
                    : !Number.isInteger(i.quantity) && !line.weighted))
                throw new BadRequestError("Check the original selling unit and return quantity.");
              if (line.tracking!=="none" && line.packFactor &&
                  (i.quantity!==Number(line.quantity) || i.serialIds || i.packFactor)) {
                if(!allowed.trackedReturns) throw deny();
                if(line.tracking==="serial" && i.quantity!==Number(line.quantity) && !i.serialIds)
                  throw new BadRequestError("Select each serial being returned.");
              }
            }
          }
        }
        if (
          (
            await tx.execute(
              sql`SELECT FROM sale_payments WHERE business_id=${b} AND sale_id=${cmd.saleId} AND payment_method<>'cash'
                AND (${cmd.action} <> 'return' OR payment_method NOT IN ('card','bangla_qr'))`,
            )
          ).rowCount
        )
          throw new ConflictError(
            cmd.action === "return"
              ? "Review this tender in the web returns workflow."
              : "Use an original-tender return for non-cash payments.",
          );
      }
    },
    async commit(tx, values) {
      if (cmd.action === "exchange" && values.difference !== cmd.difference)
        throw new ConflictError(
          "The exchange difference changed. Check the replacement and original invoice.",
        );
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
      if (!(verified ? allowed.trackedVerifiedPayment : allowed.trackedCustomerPayment)) throw deny();
      if ((cmd.delivery || cmd.charges?.length) && !allowed.trackedExtras) throw deny();
      if (cmd.items.some(i => i.priceOverride) && !allowed.trackedPriceOverride) throw deny();
    }
    if (items.length) {
      const ids = [...new Set(items.map((row) => row.variantId))];
      const valid = await pool.query(
        `SELECT v.id FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
     WHERE v.business_id=$1 AND v.id=ANY($2::int[]) AND p.status='active' AND v.status='active'
       AND (coalesce(p.tracking_type,'none')='none' OR $3::boolean)`,
        [b, ids, trackedPayment || (cmd.action === "exchange" && allowed.trackedExchange)],
      );
      if (valid.rowCount !== ids.length)
        throw new BadRequestError("Check active counter items and stock selection access.");
    }
    if ("items" in cmd) {
      checkPricing(cmd,can("pos.apply_discount"));
      checkInstalledLines(cmd.items,can("pricing.price_override"));
      if((cmd.delivery || cmd.charges?.length) &&
         (!advancedEnabled() || !env.nativeDelivery || !can("pos.view") || !can("products.view")))
        throw deny();

      if (
        cmd.cash >= cmd.total ||
        (cmd.cash > 0 && !allowed.split) ||
        (cmd.customerId && !can("customers.view")) ||
        (["due", "store_credit", "loyalty_points"].includes(cmd.action) && !cmd.customerId) ||
        ((cmd.action === "loyalty_points") !== (cmd.points !== undefined))
      )
        throw new BadRequestError(
          "Check the cash portion, customer and payment method.",
        );
      const amount = Math.round((cmd.total - cmd.cash) * 100) / 100;
      const data = createSalePayloadSchema.parse({
        customerId: cmd.customerId,
        ...(cmd.delivery && {delivery:cmd.delivery}),
        ...(cmd.charges?.length && {charges:cmd.charges}),
        idempotencyKey: cmd.key,
        saleDate: new Date().toISOString(),
        items: cmd.items.map((i) => ({ ...i, unitPrice: 0, discount: i.discount ?? null })),
        discount: cmd.discount ?? null,
        ...(cmd.couponCode && {couponCode:cmd.couponCode}),
        vatPercent: 0,
        reviewedTotal: cmd.total,
        payments: [
          { method: cmd.action, amount },
          ...(cmd.cash
            ? [{ method: "cash", amount: cmd.cash, tendered: cmd.cash }]
            : []),
        ],
      });
      if (cmd.action !== "card" && cmd.action !== "bangla_qr")
        await createSale(b, l, u, data, t, {
          desktopShift: cmd.shiftId,
          installedOverride:can("pricing.price_override"),
          nativeCredit: operation,
          trackedCustomerPayment: trackedPayment,
        });
      else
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
      if (cmd.action === "exchange") {
        checkPricing({...cmd,items:cmd.replacements},can("pos.apply_discount"));
        checkInstalledLines(cmd.replacements, can("pricing.price_override"));
        if (cmd.charges && !allowed.exchangeCharges) throw deny();
        const adjusted = cmd.charges || cmd.partial || cmd.discount || cmd.couponCode ||
          cmd.replacements.some(i => i.priceOverride || i.discount || i.batchId || i.serialNumbers || !Number.isInteger(i.quantity));
        if (adjusted && (!cmd.reviewedTotal || cmd.customerId === undefined ||
            (cmd.customerId && !can("customers.view"))))
          throw new BadRequestError("Review the replacement basket and customer first.");
      }
      const exchange: ExchangePayload | undefined =
        cmd.action === "exchange"
          ? {
              returns: [cmd.saleItemId, ...cmd.additional ?? []].map(saleItemId => {
                const part = cmd.partial?.find(p => p.saleItemId === saleItemId);
                return part ? {saleItemId, quantity:part.quantity,...(part.serialIds && {serialIds:part.serialIds})} : {saleItemId};
              }),
              replacements: cmd.replacements,
              ...(cmd.charges && {charges:cmd.charges}),
              ...(cmd.reviewedTotal && {reviewedTotal:cmd.reviewedTotal,customerId:cmd.customerId ?? null}),
              ...(cmd.discount && {discount:cmd.discount}),
              ...(cmd.couponCode && {couponCode:cmd.couponCode}),
              disposition: "restock",
              reason: "customer_request",
              notes: cmd.reason,
              idempotencyKey: cmd.key,
              refundMethod: "cash",
              additionalPayments:
                cmd.difference > 0
                  ? [
                      {
                        method: "cash",
                        amount: cmd.difference,
                        tendered: cmd.difference,
                      },
                    ]
                  : [],
            }
          : undefined;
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
            reason: "customer_request",
            notes: cmd.reason,
            disposition: "restock",
            refundMethod: "original_tenders",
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

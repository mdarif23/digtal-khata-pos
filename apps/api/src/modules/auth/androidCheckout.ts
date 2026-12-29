import { getAllowMultipleDrawerSessions } from "../posSettings/posSettings.service.js";
import { checkInstalledLines, advancedEnabled, nativeQuantity, nativeOverride, checkPricing, nativeCoupon, nativeDiscount, pricingEnabled } from "../pricing/registerPricing.js";
import { registerBundles } from "../pricing/registerBundles.js";
import { registerCustomer } from "./registerCustomer.js";
import { countFields, closingFields, registerCountStatus } from "./registerCounts.js";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { installedBarcode } from "./installedBarcode.js";
import { choices } from "../sales/stockChoices.js";
import { saleInputV1, saleChargeSchema } from "@ezpos/contracts";
import { listCounterDeliveryZones } from "../commerce/deliveryZones.service.js";
import { env } from "../../config/env.js";
import { db, pool } from "../../db/schema/index.js";
import { readBusinessActor } from "../../middleware/business.js";
import { storeIdentity } from "../../store/runtime.js";
import { eligible, issue, transaction } from "../../store/enrollment.js";
import {
  ForbiddenError,
  ConflictError,
  BadRequestError,
} from "../../utils/handleError.js";
import { hashToken } from "../../utils/tokens.js";
import {
  variantNameSql,
  variantOptionsJoinSql,
} from "../../utils/variantDisplay.js";
import { createTerminal } from "../hardware/terminals.service.js";
import {
  createRegister,
  openSession,
  closeSession,
  listRegisters,
  getCurrentSession,
} from "../cashRegisters/cashRegisters.service.js";
import { createSale, quoteSaleTotals } from "../sales/sales.service.js";
import { authenticateUser } from "./auth.service.js";
import { signInInput, verifyDevice } from "./deviceSessions.js";

const id = z.number().int().positive().max(2147483647);
const money = z.number().nonnegative().max(99999999.99).multipleOf(0.01);
function enabled() {
  if (!env.androidReads || !env.androidCheckout)
    throw new ForbiddenError("Android checkout is paused.");
}

// Self-service is limited to a new counter owned by this installation. Never
// replace another station or bypass terminal limits. Retrying a lost setup
// response finds the same names and only reissues an unclaimed assignment.
export async function setup(input: unknown) {
  enabled();
  if (!env.nativeEnrollmentEnabled)
    throw new ForbiddenError("Enrollment is paused.");
  const d = signInInput
    .omit({ code: true, terminalId: true })
    .extend({ platform: z.literal("android") })
    .strict()
    .parse(input);
  const { user } = await authenticateUser(d);
  const { businessId: b, locationId: l } = d;
  const scope = { businessId: b, locationId: l };
  const store = storeIdentity();
  const actor = await readBusinessActor(b, user.id, "owner");
  if (
    actor?.status !== "active" ||
    actor.subscriptionAccess.accessMode !== "full" ||
    (env.syncEnabled && (store?.businessId !== b || store.locationId !== l))
  )
    throw new ForbiddenError("An active owner is required.");
  const name =
    "Android " +
    hashToken(d.installationId + ":" + d.installationKey).slice(0, 14);
  return transaction(async (c) => {
    const {
      rows: [lock],
    } = await c.query(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1,2)) AS acquired",
      [name],
    );
    if (!lock.acquired) throw new ConflictError("Phone setup is in progress.");
    await eligible(c, scope, user.id, true);
    const {
      rows: [shop],
    } = await c.query("SELECT mode FROM businesses WHERE id=$1", [b]);
    if (shop.mode === "online_only")
      throw new ForbiddenError("Physical checkout required.");
    const {
      rows: [paired],
    } = await c.query(
      `SELECT id,business_id,location_id,station_hash,station_expires_at>now() AS live
      FROM pos_terminals WHERE station_hash LIKE $1 AND status='active'`,
      ["installed:" + d.installationId + ":%"],
    );
    if (paired) {
      if (
        !paired.live ||
        paired.business_id !== b ||
        paired.location_id !== l ||
        !paired.station_hash.startsWith(
          "installed:" +
            d.installationId +
            ":" +
            hashToken(d.installationKey) +
            ":",
        )
      )
        throw new ConflictError(
          "Review the existing station before moving this phone.",
        );
      return { terminalId: paired.id };
    }
    const {
      rows: [existing],
    } = await c.query(
      "SELECT id,station_hash FROM pos_terminals WHERE business_id=$1 AND location_id=$2 AND name=$3",
      [b, l, name],
    );
    if (existing?.station_hash)
      throw new ConflictError("Review the assigned counter.");
    const terminalId: number =
      existing?.id ?? (await createTerminal(b, l, name, user.id)).id;
    if (!(await listRegisters(b, l)).some((r) => r.name === name))
      await createRegister(b, l, name);
    const ticket = await issue(scope, user.id, { kind: "station", terminalId });
    return { terminalId, code: ticket.code };
  });
}

export async function till(
  header: string | undefined,
  ...permissions: string[]
) {
  enabled();
  const s = await verifyDevice(header);
  if (
    s.platform !== "android" ||
    !s.terminalId ||
    s.accessMode !== "full" ||
    !["cash_register.view", ...permissions].every((p) =>
      s.permissions.includes(p),
    )
  )
    throw new ForbiddenError(
      "Verify this Android till and cashier permissions.",
    );
  return { ...s, terminalId: s.terminalId };
}
type Till = Awaited<ReturnType<typeof till>>;
export async function current(s: Till) {
  const shift = await getCurrentSession(s.businessId, s.userId, { terminalId: s.terminalId, includeCloseWindow: true });
  if (
    shift &&
    (shift.terminalId !== s.terminalId || shift.locationId !== s.locationId)
  )
    throw new ConflictError("Finish your shift on the original counter.");
  return shift;
}
export async function hasOfflineSchema() {
  if (env.syncEnabled) return false;
  const {
    rows: [row],
  } = await pool.query(`SELECT to_regclass('android_offline_grants') IS NOT NULL
    AND to_regclass('android_offline_approvals') IS NOT NULL
    AND to_regclass('android_offline_cancellations') IS NOT NULL AS ready`);
  return row?.ready === true;
}
export async function status(header?: string) {
  const s = await till(header);
  const shift = await current(s);
  const drawers = shift
    ? []
    : (await listRegisters(s.businessId, s.locationId))
        .filter((r) => r.status === "active" && !r.openSession)
        .map(({ id, name }) => ({ id, name }));
  const offline =
    !!shift &&
    env.androidOffline &&
    (await hasOfflineSchema()) &&
    !!(
      await pool.query(
        `SELECT FROM android_offline_approvals WHERE business_id=$1 AND location_id=$2
      AND terminal_id=$3 AND user_id=$4 AND installation_id=$5 AND valid_until>now()`,
        [s.businessId, s.locationId, s.terminalId, s.userId, s.installationId],
      )
    ).rowCount;
  const pricing = !!shift && pricingEnabled() && ["pos.view","pos.create_sale","products.view"].every(p=>s.permissions.includes(p));
  return { shift, drawers, offline, advanced:advancedEnabled(),
    ...(env.androidHardware && { hardware: {
      receipt: s.permissions.includes("pos.create_sale"),
      label: s.permissions.includes("products.view") && s.permissions.includes("products.print_labels"),
      drawer: !env.drawerPaused && s.permissions.includes("pos.create_sale") && s.permissions.includes("cash_drawer.open"),
    }}),
    ...await registerCountStatus(s.businessId, shift?.id),
    quickKeys:!!shift && advancedEnabled() && ["pos.view","products.view","pos.create_sale"].every(p=>s.permissions.includes(p)),
    priceOverride: advancedEnabled() && pricingEnabled() && s.permissions.includes("pricing.price_override"),
    delivery: !!shift && deliveryEnabled(s), tracking: trackingEnabled(s), customerLookup: !!shift && customerEnabled(s),
    pricing, manualDiscount: pricing && s.permissions.includes("pos.apply_discount") };
}
export async function open(header: string | undefined, input: unknown) {
  const s = await till(header, "cash_register.open");
  const { drawer, amount, denominations } = z
    .object({ drawer: id, amount: money, ...countFields })
    .strict()
    .parse(input);
  if (await current(s)) throw new ConflictError("Refresh your current shift.");
  return openSession(
    s.businessId,
    s.userId,
    s.locationId,
    drawer,
    amount,
    s.terminalId,
    await getAllowMultipleDrawerSessions(s.businessId),
    { openingDenominations: denominations ?? null },
  );
}
export async function close(header: string | undefined, input: unknown) {
  const s = await till(header, "cash_register.close");
  const { shiftId, counted, key, denominations, notes, closeWindow } = z
    .object({ shiftId: id, counted: money, key: z.uuid(), ...closingFields })
    .strict()
    .parse(input);
  const { rowCount } = await pool.query(
    `SELECT FROM register_sessions WHERE id=$1 AND business_id=$2 AND user_id=$3 AND terminal_id=$4`,
    [shiftId, s.businessId, s.userId, s.terminalId],
  );
  if (!rowCount) throw new ForbiddenError("Use the original shift.");
  return closeSession(
    s.businessId,
    s.userId,
    false,
    shiftId,
    counted,
    notes,
    { allowedLocationIds: [s.locationId], countRequestId: key, countedDenominations: denominations ?? null,
      nativeCloseWindow: closeWindow ?? null },
  );
}

const query = z.object({ q: z.string().trim().max(120).default("") });
export async function customers(header: string | undefined, input: unknown) {
  const s = await till(header, "customers.view", "pos.create_sale");
  const { q } = query.strict().parse(input);
  return (
    await pool.query(
      `SELECT id,name,right(phone,4) AS suffix FROM customers WHERE business_id=$1
    AND (name ILIKE $2 OR phone ILIKE $2) ORDER BY name,id LIMIT 25`,
      [s.businessId, "%" + q + "%"],
    )
  ).rows;
}
function customerEnabled(s: Till) {
  return env.androidCustomers && !env.syncEnabled &&
    ["pos.view","customers.view","products.view","pos.create_sale"].every(p=>s.permissions.includes(p));
}

export async function customer(header:string|undefined,input:unknown) {
  const s=await till(header,"pos.view","customers.view","products.view","pos.create_sale");
  if (!customerEnabled(s)) throw new ForbiddenError("Customer lookup unavailable.");
  const {customerId,shiftId,variantId,before}=z.object({
    customerId:id,shiftId:id,variantId:id.optional(),before:id.optional(),
  }).strict().parse(input);
  if ((await current(s))?.id!==shiftId) throw new ConflictError("Refresh your current shift.");
  const actor=await readBusinessActor(s.businessId,s.userId);
  if (actor?.status!=="active" || actor.subscriptionAccess.accessMode!=="full")
    throw new ForbiddenError("Customer lookup unavailable.");
  const summary=await registerCustomer(s.businessId,s.locationId,customerId,actor.membership.permissions,before);
  if (!summary.products) {
    if (variantId) throw new ForbiddenError("Purchase suggestions unavailable.");
    return summary;
  }
  // Recheck the customer's current branch history on every add. Do not
  // accept a client price, use a stale catalog page or copy a previous lot.
  const ids=summary.products.map(p=>p.variantId);
  const eligible=ids.length ? (await pool.query(
    `SELECT v.id,coalesce(p.tracking_type,'none') AS tracking
     FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
     WHERE v.business_id=$1 AND v.id=ANY($2::int[]) AND (coalesce(p.tracking_type,'none')='none'
        OR ($3 AND p.tracking_type='batch'))`,[s.businessId,ids,trackingEnabled(s)])).rows : [];
  const products=summary.products.filter(p=>eligible.some(v=>v.id===p.variantId));
  if (!variantId) return {...summary,products};
  if (!products.some(p=>p.variantId===variantId)) throw new ConflictError("Refresh the available purchases.");
  const page=await catalogPage(s,{tracked:"1"},variantId);
  const item=page.items[0];
  if (!item || item.tracking==="serial") throw new ConflictError("Refresh the available purchases.");
  return item;
}

export function trackingEnabled(s: Till) {
  return env.androidTracking && !env.syncEnabled && s.permissions.includes("inventory.view");
}

export async function tracking(header:string|undefined,input:unknown) {
  const s=await till(header,"inventory.view","products.view","pos.create_sale");
  if(!trackingEnabled(s)) throw new ForbiddenError("Connected tracking is unavailable.");
  const c=z.object({variantId:id,kind:z.enum(["batch","serial"]),q:z.string().trim().max(100),
    after:z.number().int().min(0).max(2147483647)}).strict().parse(input);
  const rows=await choices(s,c.variantId,c.kind,c.q,c.after);
  return {items:rows.slice(0,20),more:rows.length>20};
}
export async function catalog(header: string | undefined, input: unknown) {
  const s = await till(header, "products.view", "pos.create_sale");
  if(typeof input==="object" && input && "scan" in input){
    const {scan,tracked}=z.object({scan:z.string().trim().min(1).max(120),tracked:z.literal("1").optional(),
      after:z.coerce.number().max(0).min(0).optional()}).strict().parse(input);
    const match=await installedBarcode(s.businessId,scan,!!tracked && trackingEnabled(s));
    if(match.matchType==="not_found") return {items:[],more:false};
    if(match.matchType==="ambiguous") throw new ConflictError(match.detail);
    const page=await catalogPage(s,{tracked},match.variantId);
    const item=page.items[0];
    if(!item) throw new ConflictError("Refresh your catalog and check the selected variant.");
    return {items:[{...item,scan:{unitId:match.unit?.conversionId??null,
      factor:match.unit?.conversionFactor??1,quantity:match.weight??1,weighted:!!match.weight}}],more:false};
  }
  return catalogPage(s,input);
}
export async function catalogPage(s:Till,input:unknown,exactId?:number) {
  const { q, barcode, after, tracked } = query
    .extend({
      tracked: z.literal("1").optional(),
      barcode: z.string().trim().min(1).max(120).optional(),
      after: z.coerce.number().int().min(0).max(2147483647).default(0),
    })
    .strict()
    .parse(input);
  const term = "%" + q + "%";
  const match = exactId ? sql`v.id=${exactId}` : barcode
    ? sql`v.barcode=${barcode}`
    : sql`(p.name ILIKE ${term} OR v.sku ILIKE ${term} OR v.barcode ILIKE ${term})`;
  const { rows } =
    await db.execute(sql`SELECT v.id,${variantNameSql(sql`p.name`, sql`opts.option_label`)} AS name,
    v.sku,v.barcode,coalesce(u.abbreviation,'pc') AS unit,v.selling_price AS price,
    coalesce(p.tracking_type,'none') AS tracking,
    (${advancedEnabled()} AND coalesce(v.sold_by_weight,false)) AS "soldByWeight",
    CASE WHEN ${s.permissions.includes("inventory.view")} THEN
      coalesce(stock.quantity,0)::float8 END AS "onHand",
    COALESCE((SELECT json_agg(pack ORDER BY pack.factor) FROM (
      SELECT DISTINCT ON(c.unit_id) c.id,x.abbreviation AS label,c.conversion_factor AS factor
      FROM product_unit_conversions c JOIN units x ON x.id=c.unit_id AND x.business_id=p.business_id
      WHERE c.product_id=p.id AND c.business_id=p.business_id AND (c.variant_id IS NULL OR c.variant_id=v.id)
      AND c.status='active' AND c.is_sale_enabled AND c.conversion_factor>=1
      AND c.conversion_factor=trunc(c.conversion_factor)
      ORDER BY c.unit_id,c.variant_id NULLS LAST,c.id) pack),'[]') AS packs
    FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    LEFT JOIN units u ON u.id=p.unit_id AND u.business_id=p.business_id
    LEFT JOIN inventory_stock stock ON stock.business_id=v.business_id
      AND stock.location_id=${s.locationId} AND stock.variant_id=v.id
    ${variantOptionsJoinSql("v", "opts")}
    WHERE v.business_id=${s.businessId} AND v.id>${after} AND p.status='active' AND v.status='active'
      AND (coalesce(p.tracking_type,'none')='none' OR
        (${!!tracked && trackingEnabled(s)} AND p.tracking_type IN ('batch','serial'))) AND ${match}
    ORDER BY v.id LIMIT 21`);
  return { items: rows.slice(0, 20), more: rows.length > 20 };
}

export async function bundles(header:string|undefined, input:unknown) {
  const s = await till(header,"pos.view","pos.create_sale","products.view");
  const {shiftId} = z.object({shiftId:id}).strict().parse(input);
  if ((await current(s))?.id!==shiftId) throw new ConflictError("Refresh the current shift.");
  return registerBundles(s.businessId,s.locationId);
}

function deliveryEnabled(s: Till) {
  return env.nativeDelivery && !env.syncEnabled &&
    ["pos.view","pos.create_sale","products.view"].every(p=>s.permissions.includes(p));
}

export async function deliveryZones(header:string | undefined, input:unknown) {
  const s = await till(header,"pos.view","pos.create_sale","products.view");
  const {shiftId}=z.object({shiftId:id}).strict().parse(input);
  if(!deliveryEnabled(s) || (await current(s))?.id !== shiftId)
    throw new ForbiddenError("Verify the connected delivery register.");
  const zones=await listCounterDeliveryZones(s.businessId);
  return zones.map(({id,name,storefrontName,rate,freeThreshold})=>({
    id,name,storefrontName,rate:Number(rate),freeThreshold:freeThreshold==null ? null : Number(freeThreshold),
  }));
}

const cart = z
  .object({
    shiftId: id,
    customerId: id.nullable(),
    delivery: saleInputV1.shape.delivery.unwrap().omit({quotedFee:true}).extend({zoneId:id}).strict().optional(),
    charges: z.array(saleChargeSchema.extend({amount:money.positive()}).strict()).max(20).optional(),
    discount: nativeDiscount.optional(),
    couponCode: nativeCoupon.optional(),
    items: z
      .array(
        z
          .object({
            variantId: id,
            quantity: nativeQuantity,
            priceOverride: nativeOverride.optional(),
            uomConversionId: id.nullable(),
            trackedPackSize: id.optional(),
            discount: nativeDiscount.optional(),
            batchId:id.optional(),
            batchScan:z.uuid().optional(),
            serialNumbers:z.array(z.string().trim().min(1).max(100)).min(1).max(100).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export function binding(s: Till) {
  return JSON.stringify([
    s.destination,
    s.businessId,
    s.locationId,
    s.terminalId,
    s.userId,
    s.installationId,
  ]);
}
function signature(value: string) {
  return createHmac("sha256", env.jwtSecret)
    .update("android-cash-v1:" + value)
    .digest("hex");
}
function checkCustomer(s: Till, customerId: number | null) {
  if (customerId !== null && !s.permissions.includes("customers.view"))
    throw new ForbiddenError("Customer access required.");
}
export async function quote(header: string | undefined, input: unknown) {
  const s = await till(header, "pos.create_sale", "products.view");
  const order = cart.parse(input);
  checkInstalledLines(order.items,s.permissions.includes("pricing.price_override"));
  if ((order.delivery || order.charges?.length) && !deliveryEnabled(s))
    throw new ForbiddenError("Delivery and charges are paused.");
  if ((await current(s))?.id !== order.shiftId)
    throw new ConflictError("Open your shift first.");
  checkCustomer(s, order.customerId);
  checkPricing(order,s.permissions.includes("pos.apply_discount"));
  const ids = [...new Set(order.items.map((item) => item.variantId))];
  const valid = await pool.query(
    `SELECT v.id,coalesce(p.tracking_type,'none') AS tracking FROM product_variants v JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id
    WHERE v.business_id=$1 AND v.id=ANY($2::int[]) AND p.status='active' AND v.status='active'
    `,
    [s.businessId, ids],
  );
  if (valid.rowCount !== ids.length)
    throw new BadRequestError("Choose active items.");
  const seen=new Set<number>();
  for(const line of order.items) {
    const kind=valid.rows.find(v=>v.id===line.variantId)?.tracking;
    if(line.batchScan && (!line.batchId || kind!=="batch")) throw new BadRequestError("Select the scanned batch.");
    if(kind==="none" && !line.batchId && !line.serialNumbers) continue;
    const pieces=line.quantity*(line.trackedPackSize??1);
    if(line.uomConversionId && (!advancedEnabled() || !line.trackedPackSize || !(await pool.query(
      `SELECT 1 FROM product_unit_conversions WHERE business_id=$1 AND id=$2 AND conversion_factor=$3
        AND status='active' AND is_sale_enabled`,[s.businessId,line.uomConversionId,line.trackedPackSize])).rowCount))
      throw new ConflictError("Check the current package size.");
    if(!trackingEnabled(s) || (!line.uomConversionId && line.trackedPackSize) ||
       !Number.isSafeInteger(pieces) || seen.has(line.variantId) ||
       !(kind==="batch" && line.batchId && !line.serialNumbers ||
         kind==="serial" && !line.batchId && line.serialNumbers?.length===pieces &&
         new Set(line.serialNumbers).size===pieces))
      throw new BadRequestError("Choose one exact batch or distinct serials for each tracked item.");
    seen.add(line.variantId);
    const rows=await choices(s,line.variantId,kind,"",0,line);
    if(rows.length!==(line.serialNumbers?.length??1) ||
       rows.some(r=>Number(r.available)<(kind==="serial"?rows.filter(i=>i.batchId===r.batchId).length:pieces)))
      throw new ConflictError("Selected stock is no longer available. Choose again.");
  }
  const totals = await quoteSaleTotals(
    s.businessId,
    s.locationId,
    {
      items: order.items,
      customerId: order.customerId,
      cartDiscount: order.discount ?? null,
      deliveryZoneId: order.delivery?.zoneId,
      charges: order.charges,
      couponCode: order.couponCode,
      vatPercent: 0,
    },
    false,
    undefined,
    true,
  );
  if (totals.componentShortage) throw new ConflictError(totals.componentShortage, "COMPONENT_STOCK_SHORTAGE");
  if (totals.couponError) throw new BadRequestError(totals.couponError);
  if (
    !totals.installedLines ||
    totals.finalTotal <= 0 ||
    (totals.marginProtection.reviewKey && !(advancedEnabled() && pricingEnabled() && env.nativeCash))
  )
    throw new BadRequestError(
      "This cart requires review at a staffed counter.",
    );
  const key = randomUUID();
  const saleDate = new Date().toISOString();
  const reviewRequired = !!totals.marginProtection.reviewKey;
  const reviewed = {
    ...(reviewRequired && {reviewRequired}),
    order,
    scope: binding(s),
    saleDate,
    key,
    total: totals.finalTotal,
    lines: totals.installedLines,
    ...(order.delivery && {deliveryFee:totals.deliveryFee}),
  };
  const value = JSON.stringify(reviewed);
  if(value.length>50000) throw new BadRequestError("Split the basket before taking payment.");
  return {
    value,
    ...(reviewRequired && {reviewRequired}),
    signature: signature(value),
    key,
    total: totals.finalTotal,
    subtotal: totals.itemsBase,
    ...(order.delivery && {deliveryFee:totals.deliveryFee}),
    ...(order.charges?.length && {charges:order.charges}),
    discount: Math.round((totals.itemsBase - totals.afterDiscount + (totals.coupon?.discountAmount ?? 0)) * 100) / 100,
    ...(pricingEnabled() && {
      itemDiscount:totals.itemDiscount, cartDiscount:totals.cartDiscountAmount,
      promotions:totals.promotions?.applied.map(({id,name,amount})=>({id,name,amount})),
      nearMisses:totals.nearMisses?.map(({name,reason})=>({name,reason})),
      coupon:totals.coupon && {code:totals.coupon.code,discountAmount:totals.coupon.discountAmount},
    }),
    vat: totals.vat,
  };
}
export async function pay(header: string | undefined, input: unknown) {
  const s = await till(header, "pos.create_sale", "products.view");
  const proof = z
    .object({
      value: z.string().max(50000),
      signature: z.string().length(64),
      cash: money,
    })
    .strict()
    .parse(input);
  if (signature(proof.value) !== proof.signature)
    throw new BadRequestError("Invalid quote.");
  const { order, scope, saleDate, key, total, lines, deliveryFee, reviewRequired } = z
    .object({
      order: cart,
      reviewRequired:z.boolean().optional(),
      scope: z.string(),
      saleDate: z.iso.datetime(),
      key: z.uuid(),
      total: money,
      deliveryFee: money.optional(),
      lines: z.string(),
    })
    .parse(JSON.parse(proof.value));
  if (reviewRequired) throw new ForbiddenError("Use connected manager review for this basket.");
  if (scope !== binding(s))
    throw new ForbiddenError("Use the original Android till.");
  checkCustomer(s, order.customerId);
  if (proof.cash < total) throw new BadRequestError("Collect the full amount.");
  // The server issues the operation key and timestamps. Replaying the exact
  // envelope is safe even after the shift closes or quote expires. Fresh
  // charges recheck scope, prices, unit factors, shift and stock in createSale.
  const sale = saleInputV1.parse({
    saleDate,
    customerId: order.customerId,
    items: order.items.map((i) => ({ ...i, unitPrice: 0, discount: i.discount ?? null })),
    payments: [{ method: "cash", amount: total, tendered: proof.cash }],
    reviewedTotal: total,
    ...(order.delivery && {delivery:{...order.delivery,quotedFee:deliveryFee}}),
    ...(order.charges?.length && {charges:order.charges}),
    vatPercent: 0,
    discount: order.discount ?? null,
    ...(order.couponCode && {couponCode: order.couponCode}),
    idempotencyKey: key,
  });
  const { receipt: r } = await createSale(
    s.businessId,
    s.locationId,
    s.userId,
    sale,
    s.terminalId,
    {
      desktopShift: order.shiftId,
      androidQuote: { lines, expiresAt: Date.parse(saleDate) + 5 * 60_000,
        tracking:trackingEnabled(s), canOverride:s.permissions.includes("pricing.price_override"), canDiscount:s.permissions.includes("pos.apply_discount") },
    },
  );
  return {
    key,
    invoice: r.invoiceNumber,
    date: r.saleDate,
    business: r.business?.name,
    currency: r.business?.currency,
    total: r.finalTotal,
    vat: r.vat,
    discount: r.discount,
    ...(r.deliveryFee != null && {deliveryFee:r.deliveryFee}),
    ...(r.charges?.length && {charges:r.charges.map(c=>({label:c.label,amount:c.amount}))}),
    cash: proof.cash,
    change: r.change,
    items: r.items.map((i) => ({
      name: i.productName,
      variant: i.variantName,
      quantity: i.enteredQuantity ?? i.quantity,
      unit: i.enteredUnitAbbreviation ?? i.unitName ?? "pc",
      total: i.lineTotal,
    })),
  };
}

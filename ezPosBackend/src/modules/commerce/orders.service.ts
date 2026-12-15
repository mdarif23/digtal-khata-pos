import { protectOtherHolds } from "../inventory/stockCommitments.js";
import {websitePrices} from "./websitePricing.js";
import { readPolicy } from "../integrations/channelPolicy.js";
import { lockOnlineCheckout, type OnlineAccess } from "../businesses/checkoutAccess.js";
import { recordDueCollectionInTx } from "../cashRegisters/cashRegisters.service.js";
import {quoteGrowth,saveGrowth,type GrowthInput} from "../storefronts/growth.js";
import {serialNumbers} from "../../db/schema/serialNumbers.js";
import {createWarrantiesForSaleItems} from "../warranty/warrantyEngine.service.js";
import { inventoryReservations } from "../../db/schema/inventoryReservations.js";
import { onlineOrderPayments } from "../../db/schema/onlineOrderPayments.js";
import { purchasePaths, requirePath, offers } from "../storefronts/sellability.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { queueWhere, type WorkQueue, orderWindow, storeScope, type StoreFilter } from "./storefrontScope.js";
import { customerForShopper, normalizeEmail } from "../customerIntelligence/customerIdentity.js";
import { resolvePriceListLines } from "../pricing/priceLists.service.js";
import { evaluateMinimumFloors } from "../pricing/pricing.saleFloors.js";
import { getPricingSettingsView } from "../pricing/pricing.service.js";
import { calculateDeliveryFee } from "./deliveryZones.service.js";
import { and, asc, desc, eq, gte, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import {
  foldVariantOptionRows,
  variantNameFromMap,
  variantOptionsFromMap,
} from "../../utils/variantDisplay.js";
import { variantOptions } from "../../db/schema/variantOptions.js";
import { variantValues } from "../../db/schema/variantValues.js";
import { customers } from "../../db/schema/customers.js";
import { inventoryMovements } from "../../db/schema/inventoryMovements.js";
import { inventoryStock } from "../../db/schema/inventoryStock.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { saleItems } from "../../db/schema/saleItems.js";
import { saleItemBatchConsumptions } from "../../db/schema/saleItemBatchConsumptions.js";
import { sales } from "../../db/schema/sales.js";
import { businesses } from "../../db/schema/businesses.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../utils/handleError.js";
import { integrations } from "../../db/schema/integrations.js";
import { locations } from "../../db/schema/locations.js";
import {
  consumeStockFifo,
  insertSaleItemConsumptions,
  previewAllocatedCosts,
} from "../sales/sales.service.js";
import { emitWebhookEventInTx } from "../webhooks/webhookDelivery.service.js";
import {
  formatSaleInvoiceNumber,
  nextDocumentNumber,
} from "../../utils/documentSequence.js";
import { salePayments } from "../../db/schema/salePayments.js";
import { saleShipments } from "../../db/schema/saleShipments.js";
import { saleRefunds } from "../../db/schema/saleRefunds.js";
import { saleRefundItems } from "../../db/schema/saleRefundItems.js";
import { postSaleLedgerEntry } from "../sales/sales.ledger.js";
import { businessMemberships } from "../../db/schema/businessMemberships.js";
import { users } from "../../db/schema/users.js";
import {
  confirmReservationsForSaleInTx,
  createReservationsInTx,
  releaseReservationsForSaleInTx,
} from "./reservations.service.js";
import { recordOrderEventInTx } from "./orderTimeline.service.js";
import { fulfillmentOrderScope, isFulfillmentOrder } from "./orderFulfillmentScope.js";
import { getBomsForVariants } from "../bom/bom.service.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { pushFulfillmentToWoocommerce } from "../integrations/integrations.service.js";

/**
 * Unified online orders (Phase 9.1). An online order IS a `sales` row —
 * same items, refunds, and accounting rules as the POS — with channel
 * metadata and a reservation-based two-phase inventory flow:
 *
 *   create  → sale 'pending'/'unpaid' + active reservations (stock held)
 *   confirm → FIFO stock consumption + movements + 'completed'/'paid'
 *   cancel  → reservations released + sale 'cancelled'
 *
 * Client-submitted prices are ignored: every price is fetched from
 * product_variants inside the transaction. Serial-tracked variants are
 * assigned in POS at packing or collection after an opt-in reservation. VAT is treated as
 * tax-inclusive in v1 (architecture doc §11.2).
 */

const DEFAULT_RESERVATION_MINUTES = 30;
const PICKUP_RESERVATION_HOURS = 24;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface OnlineOrderLineInput {
  variantId: number;
  quantity: number;
}

export interface OnlineOrderCustomerInput {
  name: string;
  phone?: string | null | undefined;
  email?: string | null | undefined;
  address?: string | null | undefined;
}

export interface CreateOnlineOrderInput {
  requestHash?:string;
  // Public ingress sets this from the authenticated context, never the request body.
  onlineAccess?: OnlineAccess;
  businessId: number;
  channel: "woocommerce" | "custom_storefront";
  integrationId: number | null;
  externalOrderId?: string | null;
  externalCustomerId?: string | null | undefined;
  externalOrderNumber?: string | null;
  locationId?: number | null;
  customer: OnlineOrderCustomerInput;
  lines: OnlineOrderLineInput[];
  /** Stable key for duplicate-submission protection. */
  idempotencyKey: string;
  /** Payment method recorded for the eventual payment ("cod", "online", …). */
  paymentMethod?: string | null;
  originStorefrontId?: number;
  storefrontSession?: string | undefined;
  pickupStorefrontId?: number;
  /**
   * Storefront delivery charge (stage 5) — computed SERVER-side by the
   * caller from the storefront's zones; included in final_total.
   */
  deliveryFee?: number | undefined;
  deliveryPricing?: { rate: number; freeThreshold: number | null } | undefined;
  couponCode?:string|undefined;
  splitPart?:boolean;
  apiGatewayAccount?:string|undefined;
  apiGatewayOrigin?:string|undefined;
  quoteOnly?: boolean;
  acceptsQuote?:((snapshot:OnlineOrderTotalChanged["quote"])=>boolean)|undefined;
  deliveryZoneId?: number | null | undefined;
  reviewedLines?: {variantId:number;unitPrice:number}[] | undefined;
  reviewedFullReturn?: boolean | undefined;
  reviewedTotal?: number | undefined;
  /** Amounts received from the authenticated WooCommerce order, in input line order. */
  externalPricing?: {
    lines: { subtotal: number; net: number; vat: number }[];
    vat: number;
    deliveryFee: number;
    total: number;
  } | undefined;
  /** Shopper account placing the order (null/undefined = guest checkout). */
  shopperId?: number | null | undefined;
  /** Order-time shipping snapshot (module two). NULL fields fall back to the
   * customer record in the UI; editing the customer never rewrites these. */
  shippingName?: string | null | undefined;
  shippingPhone?: string | null | undefined;
  growth?:GrowthInput;
  pickupBranchId?: number|undefined;
  thana?:string|undefined;
  shippingAddress?: string | null | undefined;
  shippingCity?: string | null | undefined;
  shippingArea?: string | null | undefined;
  deliveryInstructions?: string | null | undefined;
  note?: string | null;
}

export interface OnlineOrderResult {
  saleId: number;
  invoiceNumber: string;
  status: "pending" | "completed" | "cancelled";
  total: number;
  currency: "BDT";
  duplicated: boolean;
  codConfirmBy?:Date|null;
  gatewayExpiresAt?:Date|null;
}

function normalizePhone(phone?: string | null): string | null {
  const trimmed = phone?.replace(/[\s-]/g, "").trim();
  return trimmed ? trimmed : null;
}

/** Round to 2dp in the numeric domain (same rule as the POS pricing util). */
function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

async function resolveLocationId(
  tx: Tx,
  businessId: number,
  integrationId: number | null,
  requested?: number | null,
): Promise<number> {
  if (requested) {
    const [location] = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(
        and(
          eq(locations.id, requested),
          eq(locations.status,"active"),
          eq(locations.businessId, businessId),
        ),
      );
    if (!location) throw new Error("Requested location does not exist.");
    return requested;
  }
  if (integrationId) {
    const [integration] = await tx
      .select({ locationId: integrations.locationId })
      .from(integrations)
      .where(and(eq(integrations.id, integrationId),eq(integrations.businessId,businessId)));
    if (!integration)throw new BadRequestError("Store unavailable for this business.");
    if (integration.locationId) return resolveLocationId(tx,businessId,null,integration.locationId);
  }
  const [defaultLocation] = await tx
    .select({ id: locations.id })
    .from(locations)
    .where(
      and(
        eq(locations.businessId, businessId),
        eq(locations.isDefault, true),
        eq(locations.status,"active"),
      ),
    );
  if (!defaultLocation) {
    throw new Error("Business has no default location to fulfill from.");
  }
  return defaultLocation.id;
}

export async function getDefaultPickupLocation(executor: Tx | typeof db, businessId: number) {
  const [location] = await executor.select({ id: locations.id, name: locations.name, address: locations.address, city: locations.city })
    .from(locations).where(and(eq(locations.businessId, businessId), eq(locations.isDefault, true),
      eq(locations.locationType, "store"), eq(locations.status, "active"))).limit(1);
  return location;
}

/** Idempotency lookup: same integration + external order id → same sale. */
async function findExistingOrder(
  tx: Tx,
  businessId: number,
  integrationId: number | null,
  externalOrderId: string | null,
  idempotencyKey: string,
) {
  if (integrationId && externalOrderId) {
    const [row] = await tx
      .select({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,requestHash:sales.idempotencyPayloadHash,channel:sales.channel,integrationId:sales.integrationId,
        status: sales.status,
        finalTotal: sales.finalTotal,
        deliveryFee: sales.deliveryFee,
        originStorefrontId: sales.originStorefrontId,
        codConfirmBy:sales.codConfirmBy,gatewayExpiresAt:sales.gatewayExpiresAt,
        pickupStorefrontId: sales.pickupStorefrontId,locationId:sales.locationId,
        shippingPhone: sales.shippingPhone,
      })
      .from(sales)
      .where(
        and(
          eq(sales.businessId, businessId),
          eq(sales.integrationId, integrationId),
          eq(sales.externalOrderId, externalOrderId),
        ),
      )
      .limit(1);
    if (row) return row;
  }
  // Idempotency-key path: covers integrations without external ids and
  // plain storefront retries.
  const [byKey] = await tx
    .select({
      id: sales.id,
      invoiceNumber: sales.invoiceNumber,requestHash:sales.idempotencyPayloadHash,channel:sales.channel,integrationId:sales.integrationId,
      status: sales.status,
      finalTotal: sales.finalTotal,
        deliveryFee: sales.deliveryFee,
      originStorefrontId: sales.originStorefrontId,
      codConfirmBy:sales.codConfirmBy,gatewayExpiresAt:sales.gatewayExpiresAt,
      pickupStorefrontId: sales.pickupStorefrontId,locationId:sales.locationId,
      shippingPhone: sales.shippingPhone,
    })
    .from(sales)
    .where(
      and(
        eq(sales.businessId, businessId),
        eq(sales.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  return byKey ?? null;
}

function assertOrderReplay(input: CreateOnlineOrderInput, existing: { requestHash:string|null;channel:string|null;integrationId:number|null;locationId:number|null; gatewayExpiresAt:Date|null; originStorefrontId: number | null; pickupStorefrontId: number | null; shippingPhone: string | null }) {
  if(existing.channel!==input.channel||existing.integrationId!==input.integrationId||
     (input.requestHash&&existing.requestHash!==input.requestHash))throw new ConflictError("This checkout ID belongs to a different request. Review the order before starting another checkout.","CHECKOUT_CONFLICT");
  if ((input.pickupStorefrontId && input.pickupBranchId && input.pickupBranchId!==existing.locationId) || (input.originStorefrontId && !!existing.gatewayExpiresAt !== (input.paymentMethod==="sslcommerz")) || existing.originStorefrontId !== (input.originStorefrontId ?? input.pickupStorefrontId ?? null) ||
      existing.pickupStorefrontId !== (input.pickupStorefrontId ?? null) || (input.pickupStorefrontId
    && normalizePhone(existing.shippingPhone) !== normalizePhone(input.shippingPhone))) {
    throw new ConflictError("This checkout key is already in use. Start a new checkout.");
  }
}

export class OnlineOrderTotalChanged extends ConflictError {
  constructor(readonly quote: {
    policyRevision?:number;locationId?:number;vat?:number;discount?:number;
    refundDeliveryOnFullReturn?: boolean;
    couponDiscount?:number;subtotal: number; deliveryFee: number; total: number;
    lines: { variantId: number; unitPrice: number; lineTotal: number }[];
  }) {
    super("The order total changed. Review the updated total before placing the order.", "ORDER_TOTAL_CHANGED");
  }
}

export async function createOnlineOrder(
  input: CreateOnlineOrderInput, parent?:Tx,
): Promise<OnlineOrderResult & { deliveryFee: number }> {
  if (input.lines.length === 0) {
    throw new Error("An order requires at least one line.");
  }

  const perform=async(tx:Tx)=>{
    if(input.requestHash&&!input.quoteOnly){
      // Match concurrent submissions before either reserves the last unit.
      const keys=["key:"+input.idempotencyKey];
      if(input.integrationId&&input.externalOrderId)keys.push("external:"+input.integrationId+":"+input.externalOrderId);
      for(const key of keys.sort())await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"online:"+input.businessId+":"+key},0))`);
    }
    const existing = input.quoteOnly ? undefined : await findExistingOrder(
      tx,
      input.businessId,
      input.integrationId,
      input.externalOrderId ?? null,
      input.idempotencyKey,
    );
    if (existing) {
      assertOrderReplay(input, existing);
      return {
        saleId: existing.id,codConfirmBy:existing.codConfirmBy,gatewayExpiresAt:existing.gatewayExpiresAt,
        invoiceNumber: existing.invoiceNumber,
        status: existing.status as OnlineOrderResult["status"],
        total: Number(existing.finalTotal ?? 0),
        deliveryFee: Number(existing.deliveryFee ?? 0),
        currency: "BDT" as const,
        duplicated: true,
      };
    }

    const origin=input.onlineAccess??(input.originStorefrontId?{kind:"hostedStorefront" as const}:null);
    if(origin&&!input.quoteOnly)await lockOnlineCheckout(tx,input.businessId,origin,input.integrationId);

    if (input.pickupStorefrontId && (input.channel !== "custom_storefront" || input.paymentMethod !== "cod")) {
      throw new BadRequestError("Store pickup requires cash payment at collection.");
    }
    let extraFee=0;
    let deliveryPricing = input.deliveryPricing;
    let policy: Awaited<ReturnType<typeof purchasePaths>> | undefined;
    if (input.originStorefrontId) {
      const paths = await purchasePaths(input.originStorefrontId,tx);
      policy=paths;
      if (paths.businessId !== input.businessId || (!input.quoteOnly && paths.status !== "published"))
        throw new BadRequestError("This store is not accepting orders.");
      const zone = requirePath(paths, !!input.pickupStorefrontId, input.paymentMethod ?? "", input.deliveryZoneId,
        input.shippingCity,input.shippingArea,input.thana);
      extraFee=Number(zone?.remoteFee??0);
      if(input.pickupStorefrontId){
        const selected=paths.pickupBranches.find(b=>b.id===(input.pickupBranchId??paths.pickupBranches[0]?.id));
        if(!selected)throw new BadRequestError("Select an available pickup branch.");
        paths.branch=paths.branches.find(b=>b.id===selected.id);
        if(selected.rule){
          await tx.execute(sql`select id from locations where id=${selected.id} for update`);
          const now=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Dhaka",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(new Date());
          if(now<selected.rule.open||now>=selected.rule.cutoff)throw new BadRequestError("Pickup is closed. Choose another branch or delivery.");
          const count=await tx.execute(sql`select count(*) n from sales where location_id=${selected.id} and pickup_storefront_id=${paths.storeId} and status='pending' and pickup_expires_at>now()`);
          if(Number(count.rows[0]?.n)>=selected.rule.capacity)throw new BadRequestError("Pickup capacity reached. Choose another branch or delivery.");
        }
      }else if(zone?.branchId)paths.branch=paths.branches.find(b=>b.id===zone.branchId);
      deliveryPricing = zone && {rate:zone.rate,freeThreshold:zone.freeThreshold};
      const options = await offers(paths,{cart:input.lines,variantIds:input.lines.map(l=>l.variantId)},tx);
      for (const [id,lines] of Map.groupBy(input.lines,l=>l.variantId)) {
        const offer = options.get(id);
        if (!offer || !(input.pickupStorefrontId ? offer.pickup : offer.delivery))
          throw new BadRequestError(offer?.reason ?? "An item is unavailable for this fulfillment option. Review your cart.");
        if (offer.stock < lines.reduce((n,l)=>n+l.quantity,0))
          throw new BadRequestError("The requested quantity is unavailable. Review your cart.");
      }
    }
    const pickupLocation = input.pickupStorefrontId ? (policy?.branch??await getDefaultPickupLocation(tx, input.businessId)) : undefined;
    if (input.pickupStorefrontId && !pickupLocation) throw new BadRequestError("Store pickup is unavailable at this storefront.");
    const locationId = pickupLocation?.id ?? policy?.branch?.id ?? await resolveLocationId(tx, input.businessId, input.integrationId, input.locationId);
    const sitePolicy=await readPolicy(tx,input.businessId,input.integrationId);
    const website=origin?.kind==="storefrontApi"?sitePolicy?.checkout:null;
    if(website&&!input.quoteOnly&&!input.acceptsQuote&&(website.deliveryFee||website.taxPercent||website.zones?.length))throw new ConflictError("Review delivery and tax using a v2 quote before ordering.");
    if(input.shippingArea&&origin?.kind==="storefrontApi"&&!website)throw new BadRequestError("No shipping areas configured.");
    if(website?.zones?.length&&!input.customer.address?.trim())throw new BadRequestError("Enter the delivery address.");
    if(input.couponCode&&!website)throw new BadRequestError("No promotions configured for this website.");
    if(input.apiGatewayOrigin&&website?.returnOrigin!==input.apiGatewayOrigin)throw new ConflictError("Website payments changed. Review a fresh quote.");
    if(sitePolicy&&sitePolicy.location_id!==locationId&&!(input.splitPart&&website?.branches.includes(locationId)))throw new BadRequestError("Choose the assigned channel location.");
    const pickupExpiresAt = pickupLocation ? new Date(Date.now() + (policy?.pickupInfo.holdHours ?? PICKUP_RESERVATION_HOURS) * 60 * 60 * 1000) : null;

    // Server-side prices and validation. Serial-tracked variants are
    // restricted to eligible cash orders and assigned during fulfillment.
    const variantIds = [...new Set(input.lines.map((l) => l.variantId))];
    const variants = await tx
      .select({
        id: productVariants.id,
        sellingPrice: productVariants.sellingPrice,
        minSellingPrice: productVariants.minSellingPrice,
        productType:products.productType,
        trackingType: products.trackingType,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(
        and(
          eq(productVariants.businessId, input.businessId),eq(products.businessId,input.businessId),
          eq(productVariants.status,"active"),eq(products.status,"active"),
          sitePolicy?.product_ids?inArray(products.id,sitePolicy.product_ids):undefined,
          inArray(productVariants.id, variantIds),
        ),
      );
    const variantById = new Map(variants.map((v) => [v.id, v]));
    if (variantById.size !== variantIds.length) {
      throw new BadRequestError(
        "One or more products do not exist for this business.",
      );
    }
    if((origin?.kind==="storefrontApi"||origin?.kind==="woocommerceIntegration")&&variants.some(v=>v.productType!=="physical"||v.trackingType==="serial"))
      throw new BadRequestError("Select physical products without serial tracking for this channel.");
    const serialized=variants.some(v=>v.trackingType==="serial");
    if(serialized&&(!policy?.serialSalesEnabled||input.paymentMethod!=="cod"))throw new BadRequestError("Serial items require an enabled store and payment on delivery or pickup.");

    const baseLines = input.lines.map((line) => ({
      ...line, unitPrice: Number(variantById.get(line.variantId)!.sellingPrice),
    }));
    // Contact details supplied at online checkout do not establish a verified
    // link to a POS customer account. Only public price assignments apply.
    const prices = input.channel === "custom_storefront" && sitePolicy?.price_mode!=="base"
      ? await resolvePriceListLines(tx, { businessId: input.businessId, locationId, customerId: null, channel: input.channel }, baseLines)
      : baseLines.map(() => null);
    const pricedLines = baseLines.map((line, index) => ({
      ...line,
      unitPrice: prices[index]?.unitPrice ?? line.unitPrice,
      source: prices[index]?.source,
    }));
    const apiPrices=website?websitePrices(website,pricedLines,input.couponCode,input.shippingArea):undefined;
    const externalPricing = input.channel === "woocommerce" ? input.externalPricing : apiPrices;
    if (externalPricing && externalPricing.lines.length !== pricedLines.length) {
      throw new BadRequestError("The WooCommerce prices do not match the order lines.");
    }
    const bomByVariant = await getBomsForVariants(input.businessId, variantIds, tx);
    if(origin?.kind==="storefrontApi"&&bomByVariant.size)throw new BadRequestError("Assemble-on-sale products require a supported fulfillment channel.");
    if (input.couponCode||pricedLines.some((line) => line.source)) {
      const costs = await previewAllocatedCosts(tx, input.businessId, locationId, pricedLines.map((line) => ({
        ...line, discount: null, trackingType: variantById.get(line.variantId)!.trackingType,
      })), bomByVariant);
      const { minMarginPercent } = await getPricingSettingsView(input.businessId, tx);
      for (const [index, line] of pricedLines.entries()) {
        if (!line.source&&!input.couponCode) continue;
        const cost = costs[index] ?? null;
        if (cost == null) throw new ConflictError("The available inventory could not be verified for the selected quantity.");
        const minSellingPrice = variantById.get(line.variantId)!.minSellingPrice;
        const violations = evaluateMinimumFloors([{
          variantId: line.variantId, quantity: line.quantity, minSellingPrice, cost,
        }], [apiPrices?.lines[index]?.net??roundMoney(line.unitPrice * line.quantity)], minMarginPercent);
        if (violations.length > 0) throw new ConflictError("An item in the cart is unavailable at the listed price.");
      }
    }
    const subtotal = externalPricing
      ? roundMoney(externalPricing.lines.reduce((sum, line) => sum + line.subtotal, 0))
      : roundMoney(pricedLines.reduce((sum, line) => sum + roundMoney(line.unitPrice * line.quantity), 0));
    const discount = externalPricing
      ? roundMoney(externalPricing.lines.reduce((sum, line) => sum + line.subtotal - line.net, 0))
      : 0;
    const baseFee = pickupLocation ? 0 : deliveryPricing
      ? roundMoney(calculateDeliveryFee(deliveryPricing, subtotal)+extraFee)
      : roundMoney(externalPricing?.deliveryFee ?? input.deliveryFee ?? 0);
    const customerId = await customerForShopper(tx, input.businessId, input.shopperId);
    const offer=input.originStorefrontId?await quoteGrowth(tx,input.originStorefrontId,input.businessId,input.shopperId??null,customerId,input.growth??{},subtotal,baseFee):null;
    const couponDiscount=offer?.coupon?.discountAmount??0;
    const deliveryFee=roundMoney(baseFee-(offer?.shippingSaved??0));
    const total = externalPricing?.total ?? roundMoney(subtotal + deliveryFee-couponDiscount);
    if(offer&&total<=0)throw new BadRequestError("This checkout requires a positive balance.");
    // The server chooses the rule. A stale browser must review a change,
    // even when the total has not changed.
    const refundDeliveryOnFullReturn = deliveryFee > 0 && policy?.refundDeliveryOnFullReturn === true;
    const rule=policy?.confirmation;
    const manual=rule && !pickupLocation && input.paymentMethod==="cod" &&
      (serialized||rule.mode==="manual" || (rule.mode==="threshold" && total>=rule.threshold));
    const codConfirmBy=manual ? new Date(Date.now()+rule.minutes*60000) : null;
    const gatewayExpiresAt=(policy||input.apiGatewayOrigin) && input.paymentMethod==="sslcommerz" ? new Date(Date.now()+DEFAULT_RESERVATION_MINUTES*60000):null;
    const heldLines=policy && !pickupLocation ? hostedHoldLines(input.lines,bomByVariant) : null;
    if ((input.originStorefrontId||input.requestHash) && pricedLines.some(l => !(l.unitPrice > 0))) throw new BadRequestError("An item has no valid price.");
    const snapshot={
        ...(input.acceptsQuote||input.quoteOnly?{policyRevision:sitePolicy?.revision??0,locationId}:{}),
        ...(apiPrices?.zone?{shippingArea:apiPrices.zone.area,estimatedDays:apiPrices.zone.days}:{}),
        ...(apiPrices?{vat:apiPrices.vat,discount}:{}),
        subtotal, deliveryFee, total,couponDiscount, refundDeliveryOnFullReturn,
        lines: pricedLines.map(({ variantId, unitPrice, quantity }) => ({
          variantId, unitPrice, lineTotal: roundMoney(unitPrice * quantity),
        })),
    };
    if ((input.acceptsQuote&&!input.acceptsQuote(snapshot)) || (input.originStorefrontId && deliveryFee > 0 && (input.reviewedFullReturn ?? false) !== refundDeliveryOnFullReturn) ||
        input.quoteOnly || (input.originStorefrontId && (input.reviewedTotal === undefined || !input.reviewedLines)) ||
        (input.reviewedTotal !== undefined && input.reviewedTotal !== total) ||
        (input.reviewedLines && pricedLines.some((l,i) => input.reviewedLines?.[i]?.variantId !== l.variantId ||
          input.reviewedLines?.[i]?.unitPrice !== l.unitPrice))) {
      throw new OnlineOrderTotalChanged(snapshot);
    }
    // One invoice-numbering regime for every channel: online orders used
    // to draw from the legacy GLOBAL sale_invoice_number_seq column default,
    // which counts from 1 independently of the per-business
    // document_sequences counter the POS path uses — the two regimes could
    // hand the same business the same INV-YYYY-NNNNNN and the unique
    // constraint then 500'd one side. Allocate from document_sequences like
    // createSale does (migration 0049 repaired the counters first).
    {
      // Match counter checkout lock order before advancing invoice numbering.
      const demand=heldLines??stockDemand(input.lines,bomByVariant);
      await tx.select({id:inventoryStock.id}).from(inventoryStock).where(and(eq(inventoryStock.businessId,input.businessId),
        eq(inventoryStock.locationId,locationId),inArray(inventoryStock.variantId,demand.map(l=>l.variantId))))
        .orderBy(inventoryStock.id).for("update");
    }
    const invoiceNumber = formatSaleInvoiceNumber(
      new Date().getFullYear(),
      await nextDocumentNumber(tx, input.businessId, "sale_invoice"),
    );
    const [sale] = await tx
      .insert(sales)
      .values({
        businessId: input.businessId,
        status: "pending",
        channel: input.channel,
        invoiceNumber,
        integrationId: input.integrationId,
        externalOrderId: input.externalOrderId ?? null,
        externalCustomerId: input.channel === "woocommerce" && input.integrationId ? input.externalCustomerId ?? null : null,
        externalOrderNumber: input.externalOrderNumber ?? null,
        locationId,
        refundDeliveryOnFullReturn,
        originStorefrontId: input.originStorefrontId ?? input.pickupStorefrontId ?? null,
        storefrontSession: input.storefrontSession ?? null,
        pickupStorefrontId: input.pickupStorefrontId ?? null,
        pickupExpiresAt,codConfirmBy,gatewayExpiresAt,pickupReadyHours:pickupLocation?policy?.pickupInfo.readyHours ?? 48:null,
        subtotal,
        discount,
        vat: externalPricing?.vat ?? 0,
        deliveryFee,
        finalTotal: total,
        paymentStatus: "unpaid",
        dueAmount: total,
        shopperId: input.shopperId ?? null,
        idempotencyKey: input.idempotencyKey,idempotencyPayloadHash:input.requestHash??null,
        shippingName: input.shippingName ?? (input.customer.name.trim().slice(0, 150) || null),
        shippingPhone: input.shippingPhone ?? input.customer.phone?.slice(0, 30) ?? null,
        shippingEmail: normalizeEmail(input.customer.email),
        shippingAddress: input.shippingAddress ?? input.customer.address ?? null,
        shippingCity: input.shippingCity ?? null,
        shippingArea: apiPrices?.zone?.area ?? input.shippingArea ?? null,
        deliveryInstructions: input.deliveryInstructions ?? null,
        note:
          input.note ??
          (input.paymentMethod ? `Payment method: ${input.paymentMethod}` : null),
      })
      // A concurrent duplicate (same business + idempotency key) that
      // committed first makes this insert a no-op; the refetch below then
      // returns the winner's order instead of a 500 on the unique violation.
      .onConflictDoNothing({
        target: [sales.businessId, sales.idempotencyKey],
      })
      .returning({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,
      });
    if (!sale) {
      const [replay] = await tx
        .select({
          id: sales.id,
          invoiceNumber: sales.invoiceNumber,requestHash:sales.idempotencyPayloadHash,channel:sales.channel,integrationId:sales.integrationId,
          status: sales.status,
          finalTotal: sales.finalTotal,
        deliveryFee: sales.deliveryFee,
          originStorefrontId: sales.originStorefrontId,codConfirmBy:sales.codConfirmBy,gatewayExpiresAt:sales.gatewayExpiresAt,
          pickupStorefrontId: sales.pickupStorefrontId,locationId:sales.locationId,
          shippingPhone: sales.shippingPhone,
        })
        .from(sales)
        .where(
          and(
            eq(sales.businessId, input.businessId),
            eq(sales.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      if (!replay) throw new Error("Sale insert returned no row.");
      assertOrderReplay(input, replay);
      return {
        saleId: replay.id,codConfirmBy:replay.codConfirmBy,gatewayExpiresAt:replay.gatewayExpiresAt,
        invoiceNumber: replay.invoiceNumber,
        status: replay.status as OnlineOrderResult["status"],
        total: Number(replay.finalTotal ?? 0),
        deliveryFee: Number(replay.deliveryFee ?? 0),
        currency: "BDT" as const,
        duplicated: true,
      };
    }

    if(offer&&input.originStorefrontId)await saveGrowth(tx,offer,input.originStorefrontId,input.businessId,sale.id,input.shopperId??null,customerId);
    if (customerId !== null) {
      await tx.update(sales).set({ customerId }).where(and(eq(sales.businessId, input.businessId), eq(sales.id, sale.id)));
    }

    for (const [index, line] of pricedLines.entries()) {
      const external = externalPricing?.lines[index];
      await tx.insert(saleItems).values({
        businessId: input.businessId,
        saleId: sale.id,
        variantId: line.variantId,
        quantity: line.quantity,
        sellingPrice: external ? Number((external.subtotal / line.quantity).toFixed(6)) : line.unitPrice,
        costAtSale: 0, // cost is computed at confirmation, when stock is consumed
        lineTotal: external?.net ?? roundMoney(line.unitPrice * line.quantity),
        discount: external ? roundMoney(external.subtotal - external.net) : 0,
        taxAmount: external?.vat ?? 0,
        priceAdjustments: line.source ? [{
          kind: "price_list", listId: line.source.listId, refId: line.source.ruleId,
          name: line.source.name, listRevision: line.source.revision, amount: 0,
        }] : [],
      });
    }

    // Hold the stock. Insufficient online availability aborts everything.
    // C3-001: composite (BOM) parents are assemble-on-sale — the PARENT is
    // not stocked, so reserving it 500s ("No stock record for variant X")
    // and confirming consumed the wrong rows. Components hold no
    // reservation either (component expansion is fractional via waste%
    // while reservations are integer) — availability is enforced at
    // confirm time, mirroring the POS assemble-on-sale contract.
    if (pickupLocation && bomByVariant.size) throw new BadRequestError("Assemble-on-sale products are unavailable for store pickup.");
    if (bomByVariant.size > 0) {
      const componentIds = [
        ...new Set(
          [...bomByVariant.values()].flatMap((components) =>
            components.map((component) => component.componentVariantId),
          ),
        ),
      ];
      const serialComponents = await tx
        .select({ id: productVariants.id })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(
          and(
            inArray(productVariants.id, componentIds),
            eq(products.trackingType, "serial"),
          ),
        );
      if (serialComponents.length > 0) {
        throw new BadRequestError(
          "Serial-tracked composite products are not supported.",
        );
      }
    }
    let reservableLines = input.lines.filter(
      (line) => !bomByVariant.has(line.variantId),
    );
    if (heldLines) reservableLines=heldLines;
    if (reservableLines.length>1) reservableLines = [...Map.groupBy(reservableLines, (line) => line.variantId)].map(([variantId, group]) => ({
      variantId, quantity: group.reduce((sum, line) => sum + line.quantity, 0),
    }));
    if (reservableLines.length > 0) {
      await createReservationsInTx(tx, {
        businessId: input.businessId,
        locationId,
        integrationId: input.integrationId,
        saleId: sale.id,
        lines: reservableLines,
        idempotencyKey: policy || pickupLocation ? null : input.idempotencyKey,
        expiresAt: pickupExpiresAt ?? codConfirmBy ?? gatewayExpiresAt ?? new Date(
          Date.now() + DEFAULT_RESERVATION_MINUTES * 60 * 1000,
        ),
      });
    }

    // Order timeline: reception from the channel (module two §7).
    await recordOrderEventInTx(tx, {
      businessId: input.businessId,
      saleId: sale.id,
      eventType: "created",
      newStatus: "pending",
      actorType: "integration",
      actorLabel:
        input.channel === "woocommerce"
          ? "WooCommerce"
          : "Storefront checkout",
      note: input.note ?? null,
      metadata: {
        externalOrderId: input.externalOrderId ?? null,
        paymentMethod: input.paymentMethod ?? null,codConfirmBy,gatewayExpiresAt,
        ...(pickupLocation && { fulfillmentMethod: "pickup", locationId, pickupExpiresAt }),
      },
    });

    const result = {
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      status: "pending" as const,
      total,
      deliveryFee,
      currency: "BDT" as const,
      duplicated: false,
    };
    // Delivery rows commit atomically with the order — no race with the
    // delivery sweep.
    await emitWebhookEventInTx(tx, input.businessId, "order.created", {
      orderId: result.saleId,
      invoiceNumber: result.invoiceNumber,
      total: result.total,
      channel: input.channel,
      externalOrderId: input.externalOrderId ?? null,
    });
    if (policy && input.paymentMethod==="cod" && !pickupLocation && !manual) {
      return {...await confirmOnlineOrderInTx(tx,input.businessId,sale.id,{paymentMode:"cod"}),deliveryFee};
    }
    return {...result,codConfirmBy,gatewayExpiresAt};
  };
  return parent?perform(parent):db.transaction(perform);
}

function stockDemand(
  lines: OnlineOrderLineInput[],
  boms: Awaited<ReturnType<typeof getBomsForVariants>>,
) {
  const quantities = new Map<number, number>();
  for (const line of lines) {
    const parts = boms.get(line.variantId);
    if (!parts) quantities.set(line.variantId, (quantities.get(line.variantId) ?? 0) + line.quantity);
    else
      for (const part of parts) {
        const qty = roundMoney(line.quantity * part.quantity * (1 + part.wastePercent / 100));
        quantities.set(
          part.componentVariantId,
          roundMoney((quantities.get(part.componentVariantId) ?? 0) + qty),
        );
      }
  }
  return [...quantities].map(([variantId, quantity]) => ({ variantId, quantity }));
}

function hostedHoldLines(
  lines: OnlineOrderLineInput[],
  boms: Awaited<ReturnType<typeof getBomsForVariants>>,
) {
  return stockDemand(lines, boms).map(({ variantId, quantity }) => {
    if (!Number.isInteger(quantity) || quantity <= 0)
      throw new BadRequestError(
        "This assembly requires fractional stock and cannot be reserved online.",
      );
    return { variantId, quantity };
  });
}

/**
 * Payment confirmed (webhook / portal). Consumes stock through the SAME
 * FIFO/batch rules the POS uses, writes the movement, confirms the
 * reservations, and completes the sale — one transaction, locked against
 * concurrent confirmations.
 *
 * paymentMode: 'prepaid' (gateway verified — sale becomes paid) or 'cod'
 * (cash on delivery — sale stays UNPAID until the collection is recorded as
 * a sale_payments ledger row at mark-paid/delivery; payment and fulfillment
 * are independent, module two §5.4).
 */
export async function confirmOnlineOrder(
  businessId: number,
  saleId: number,
  options: { serials?: Record<string,string[]>|undefined; actorUserId?: number; gatewayVerified?: boolean; paymentMode?: "prepaid" | "cod" | undefined } = {},
): Promise<OnlineOrderResult> {
  return db.transaction((tx) =>
    confirmOnlineOrderInTx(tx, businessId, saleId, options),
  );
}

/**
 * Transaction-scoped confirm — callers that already hold a transaction (the
 * order-payment verify core locks the sale row before paying) MUST use this
 * variant; opening a nested db.transaction here would deadlock on the sale
 * row lock.
 */
export async function confirmOnlineOrderInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  businessId: number,
  saleId: number,
  options: { serials?: Record<string,string[]>|undefined; actorUserId?: number; gatewayVerified?: boolean; paymentMode?: "prepaid" | "cod" | undefined; pickupActorUserId?: number | undefined } = {},
): Promise<OnlineOrderResult> {
  {
    const [sale] = await tx
      .select({
        id: sales.id,
        invoiceNumber: sales.invoiceNumber,
        status: sales.status,
        finalTotal: sales.finalTotal,
        locationId: sales.locationId,
        customerId: sales.customerId,
        commissionAttribution: sales.commissionAttribution,
        originStorefrontId: sales.originStorefrontId,
        codConfirmBy: sales.codConfirmBy,
        gatewayExpiresAt: sales.gatewayExpiresAt,
        pickupStorefrontId: sales.pickupStorefrontId,
        fulfillmentStatus: sales.fulfillmentStatus,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale) throw new NotFoundError("Order not found.");
    if (sale.status === "completed") {
      return {
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        status: "completed" as const,
        total: Number(sale.finalTotal ?? 0),
        currency: "BDT" as const,
        duplicated: true,
      };
    }
    if (sale.status !== "pending") {
      throw new ConflictError(`Order ${sale.invoiceNumber} is ${sale.status} and cannot be confirmed.`);
    }
    if (sale.gatewayExpiresAt && !options.gatewayVerified)
      throw new ConflictError("Wait for verified gateway payment.");
    if (
      sale.codConfirmBy &&
      (sale.codConfirmBy.getTime() <= Date.now() ||
        !options.actorUserId ||
        options.paymentMode === "prepaid")
    )
      throw new ConflictError("This order requires staff acceptance before its deadline.");
    const collectingPickup = options.pickupActorUserId !== undefined;
    if (
      sale.pickupStorefrontId !== null &&
      (!collectingPickup || sale.fulfillmentStatus !== "ready_for_pickup")
    ) {
      throw new ConflictError("This order can only be completed through pickup confirmation.");
    }

    const items = await tx
      .select({
        id: saleItems.id,
        variantId: saleItems.variantId,
        productId: products.id,
        trackingType: products.trackingType,
        quantity: saleItems.quantity,
      })
      .from(saleItems)
      .innerJoin(productVariants, eq(productVariants.id, saleItems.variantId))
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(eq(saleItems.saleId, saleId));

    const locationId = sale.locationId;
    if (!locationId) throw new Error("Order has no fulfillment location.");

    // C3-001: composite (BOM) parents are assemble-on-sale — confirm must
    // consume their COMPONENTS exactly like the POS engine does, never the
    // unstocked parent.
    const bomByVariant = await getBomsForVariants(
      businessId,
      items.map((item) => item.variantId),
      tx,
    );
    if (sale.codConfirmBy || sale.gatewayExpiresAt) {
      const holds = await tx
        .select()
        .from(inventoryReservations)
        .where(
          and(
            eq(inventoryReservations.saleId, saleId),
            eq(inventoryReservations.businessId, businessId),
            eq(inventoryReservations.status, "active"),
          ),
        )
        .for("update");
      const required = hostedHoldLines(
        items.map((i) => ({ variantId: i.variantId!, quantity: Number(i.quantity) })),
        bomByVariant,
      );
      if (
        holds.length !== required.length ||
        required.some(
          (l) =>
            !holds.some(
              (h) =>
                h.locationId === locationId &&
                h.variantId === l.variantId &&
                h.quantity === l.quantity &&
                h.expiresAt.getTime() > Date.now(),
            ),
        )
      )
        throw new ConflictError("The full order is no longer reserved. Review the order.");
    }
    // An expired COD reservation leaves the invoice pending. Even after staff
    // acceptance it must not consume stock committed to a newer order.
    const demand = stockDemand(
      items.map((item) => ({ variantId: item.variantId, quantity: Number(item.quantity) })),
      bomByVariant,
    );
    const requiredStock = new Map(demand.map((line) => [line.variantId, line.quantity]));
    const lockedStock = await tx
      .select({ variantId: inventoryStock.variantId, quantity: inventoryStock.quantity })
      .from(inventoryStock)
      .where(
        and(
          eq(inventoryStock.businessId, businessId),
          eq(inventoryStock.locationId, locationId),
          inArray(inventoryStock.variantId, [...requiredStock.keys()]),
        ),
      )
      .orderBy(asc(inventoryStock.id))
      .for("update");
    if (
      !requiredStock.size ||
      lockedStock.length !== requiredStock.size ||
      lockedStock.some((row) => Number(row.quantity ?? 0) + 1e-8 < requiredStock.get(row.variantId)!)
    )
      throw new ConflictError(
        "Insufficient stock to confirm this order. Review availability at the fulfillment branch.",
      );
    await protectOtherHolds(tx, businessId, locationId, requiredStock, saleId);
    if (collectingPickup) {
      if (bomByVariant.size)
        throw new ConflictError(
          "A pickup item now requires assembly. Cancel the order and place a new one.",
        );
      // Inventory decreases for this transaction may consume this order's
      // hold. The database continues to protect every other pickup and card hold.
      await tx.execute(sql`select set_config('ezpos.collected_pickup_id', ${String(saleId)}, true)`);
    }

    for (const item of items) {
      if (bomByVariant.has(item.variantId)) {
        // Assemble-on-sale: consume each component FIFO (waste-inclusive),
        // move the components ("bom_sale" — refunds restock via the
        // persisted consumptions), stamp the line cost from the component
        // total, and leave the unstocked parent alone. Insufficient
        // component stock fails the whole confirm (the order stays pending
        // for staff action instead of silently going negative).
        const components = bomByVariant.get(item.variantId)!;
        let componentTotalCost = 0;
        const consumedAll: {
          batchId: number;
          quantity: number;
          unitCost: number;
        }[] = [];
        for (const component of components) {
          const required = roundMoney(
            item.quantity * component.quantity * (1 + component.wastePercent / 100),
          );
          const [stock] = await tx
            .select({ quantity: inventoryStock.quantity })
            .from(inventoryStock)
            .where(
              and(
                eq(inventoryStock.businessId, businessId),
                eq(inventoryStock.variantId, component.componentVariantId),
                eq(inventoryStock.locationId, locationId),
              ),
            )
            .for("update");
          if (Number(stock?.quantity ?? 0) < required) {
            throw new Error(
              `Insufficient stock for component ${component.componentName}: need ${required}, have ${Number(stock?.quantity ?? 0)}.`,
            );
          }
          const componentCost = await consumeStockFifo(
            tx,
            businessId,
            locationId,
            component.componentVariantId,
            required,
          );
          await tx
            .update(inventoryStock)
            .set({ quantity: sql`${inventoryStock.quantity} - ${required}` })
            .where(
              and(
                eq(inventoryStock.businessId, businessId),
                eq(inventoryStock.locationId, locationId),
                eq(inventoryStock.variantId, component.componentVariantId),
              ),
            );
          componentTotalCost += componentCost.totalCost;
          consumedAll.push(
            ...(componentCost.consumed ?? []).map((c) => ({
              batchId: c.batchId,
              quantity: c.quantity,
              unitCost: c.unitCost,
            })),
          );
          await tx.insert(inventoryMovements).values({
            businessId,
            variantId: component.componentVariantId,
            locationId,
            movementType: "sale",
            quantity: -required,
            referenceType: "bom_sale",
            referenceId: saleId,
          });
        }
        await tx
          .update(saleItems)
          .set({
            costAtSale: roundMoney(componentTotalCost / item.quantity),
            commissionCost: roundMoney(componentTotalCost).toFixed(2),
          })
          .where(eq(saleItems.id, item.id));
        if (consumedAll.length) {
          await insertSaleItemConsumptions(tx, businessId, saleId, item.id, item.variantId, consumedAll);
        }
        continue;
      }

      // Consume the scanned unit's actual batch instead of charging an unrelated FIFO layer.
      const cost =
        item.trackingType === "serial"
          ? await (async () => {
              const scans = options.serials?.[String(item.id)] ?? [];
              if (
                !sale.originStorefrontId ||
                (!sale.codConfirmBy && !collectingPickup) ||
                scans.length !== Number(item.quantity) ||
                new Set(scans).size !== scans.length
              )
                throw new ConflictError("Scan one distinct serial per unit at the fulfillment branch.");
              const { consumeSerials } = await import("../sales/sales.service.js");
              const used = await consumeSerials(tx, businessId, item.variantId, scans, { locationId });
              const linked = await tx
                .update(serialNumbers)
                .set({ saleItemId: item.id })
                .where(
                  and(
                    eq(serialNumbers.businessId, businessId),
                    eq(serialNumbers.locationId, locationId),
                    inArray(serialNumbers.id, used.serialIds),
                  ),
                )
                .returning({ id: serialNumbers.id });
              if (linked.length !== scans.length) throw new ConflictError("Serial assignment changed.");
              await createWarrantiesForSaleItems(tx, {
                businessId,
                locationId,
                saleId,
                customerId: sale.customerId,
                saleDate: new Date(),
                items: [
                  {
                    saleItemId: item.id,
                    productId: item.productId,
                    variantId: item.variantId,
                    quantity: item.quantity,
                    serialIds: used.serialIds,
                  },
                ],
              });
              return { ...used, consumed: used.used };
            })()
          : await consumeStockFifo(tx, businessId, locationId, item.variantId, item.quantity);
      await tx
        .update(saleItems)
        .set({ costAtSale: cost.costAtSale, commissionCost: cost.totalCost.toFixed(2) })
        .where(eq(saleItems.id, item.id));
      if (cost.consumed?.length) {
        await insertSaleItemConsumptions(tx, businessId, saleId, item.id, item.variantId, cost.consumed);
      }

      const updated = await tx
        .update(inventoryStock)
        .set({
          quantity: sql`${inventoryStock.quantity} - ${item.quantity}`,
        })
        .where(
          and(
            eq(inventoryStock.businessId, businessId),
            eq(inventoryStock.variantId, item.variantId),
            eq(inventoryStock.locationId, locationId),
            ...(collectingPickup ? [gte(inventoryStock.quantity, item.quantity)] : []),
          ),
        )
        .returning({ id: inventoryStock.id });
      if (updated.length !== 1) {
        if (collectingPickup)
          throw new ConflictError("Reserved items are no longer available for this pickup.");
        throw new Error(`Stock update failed for variant ${item.variantId}.`);
      }
      await tx.insert(inventoryMovements).values({
        businessId,
        variantId: item.variantId,
        locationId,
        movementType: "sale",
        quantity: item.quantity,
        referenceType: "sale",
        referenceId: saleId,
      });
    }

    // Physical quantity drop replaces the hold.
    await confirmReservationsForSaleInTx(tx, businessId, saleId);
    if (collectingPickup)
      await tx.execute(sql`select set_config('ezpos.collected_pickup_id', '', true)`);

    // WB-01: derive the payment mode from the sale's payment rows when the
    // caller doesn't state it. A COD order has NO captured payments at
    // confirm time — money has not moved — so it must stay unpaid with the
    // full total as due (the delivery collection settles it later). callers
    // that skip this (portal confirm, Woo webhook) used to mark COD orders
    // paid, leaving an uncollectable 1040 receivable and a 409 at delivery.
    let paymentMode = sale.codConfirmBy ? ("cod" as const) : options.paymentMode;
    if (paymentMode === undefined) {
      const [captured] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(salePayments)
        .where(and(eq(salePayments.saleId, saleId), eq(salePayments.businessId, businessId)));
      paymentMode = Number(captured?.count ?? 0) > 0 ? "prepaid" : "cod";
    }

    await tx
      .update(sales)
      .set({
        status: "completed",
        // Prepaid: the gateway verify (or ledger row) already covers the
        // total. COD: money has NOT moved — the sale stays unpaid until the
        // collection is recorded (payment ≠ fulfillment, always).
        ...(paymentMode === "cod"
          ? // dueAmount already carries the full total from order creation
            // (any prepaid capture adjusts it via mark-paid).
            { paymentStatus: "unpaid" as const }
          : { paymentStatus: "paid" as const, dueAmount: 0 }),
        // Business checks passed and stock is consumed — the order is
        // CONFIRMED. Staff explicitly start processing (module two §6.3).
        fulfillmentStatus: collectingPickup ? "picked_up" : "confirmed",
        ...(collectingPickup && { pickupCode: null, saleDate: new Date() }),
      })
      .where(eq(sales.id, saleId));

    // GL posting (Phase 4): online orders now land in the SAME double-entry
    // ledger as POS sales — revenue/VAT/delivery income/COGS at confirm.
    // Money side: recorded payment rows (prepaid captures) debit cash NET of
    // their gateway fee (fee → 5080); the COD residual debits 1040
    // receivable, which the later collection entry settles. Idempotent per
    // sale via the ledger gateway; a no-op before Finance activation.
    const salePaymentRows = await tx
      .select({
        method: salePayments.paymentMethod,
        amount: salePayments.amount,
        gatewayFee: salePayments.gatewayFee,
      })
      .from(salePayments)
      .where(and(eq(salePayments.saleId, saleId), eq(salePayments.businessId, businessId)));
    await postSaleLedgerEntry(tx, {
      saleId,
      businessId,
      locationId,
      payments: salePaymentRows.map((payment) => ({
        method: payment.method,
        sslcommerzClearing: !!sale.gatewayExpiresAt && payment.method === "sslcommerz",
        amount: Number(payment.amount),
        gatewayFee: payment.gatewayFee == null ? null : Number(payment.gatewayFee),
      })),
      actorUserId: options.pickupActorUserId ?? options.actorUserId ?? null,
    });
    if (sale.commissionAttribution?.length) {
      await calculateOnlineCommissionInTx(tx, businessId, saleId, sale.commissionAttribution);
    }

    await recordOrderEventInTx(tx, {
      businessId,
      saleId,
      eventType: collectingPickup ? "picked_up" : "confirmed",
      previousStatus: collectingPickup ? "ready_for_pickup" : "pending",
      newStatus: collectingPickup ? "picked_up" : "confirmed",
      actorType: "user",
      actorUserId: options.pickupActorUserId ?? null,
    });
    if (!collectingPickup) publishRealtime(businessId, null, { kind: "order.updated", saleId });

    const result = {
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      status: "completed" as const,
      total: Number(sale.finalTotal ?? 0),
      currency: "BDT" as const,
      duplicated: false,
    };
    // O3-001: order.paid must mean money has actually moved. A COD confirm
    // has NO captured payment yet — emit it there and every ERP/accounting
    // automation would book an unpaid order as paid (the exact lie WB-01
    // removed internally). COD orders emit order.paid when their collection
    // lands (markOnlineOrderPaid → confirm prepaid, deliverOrder COD
    // collection below).
    if (paymentMode === "prepaid" && (!collectingPickup || result.total > 0)) {
      await emitWebhookEventInTx(tx, businessId, "order.paid", {
        orderId: result.saleId,
        invoiceNumber: result.invoiceNumber,
        total: result.total,
      });
    }
    return result;
  }
}

/** Cancels a pending online order and releases its reservations. */
export async function cancelOnlineOrder(
  businessId: number,
  saleId: number,
  reason?: string | null,
  actorUserId?: number | null,
): Promise<void> {
  await db.transaction((tx) => cancelOnlineOrderInTx(tx, businessId, saleId, reason, { actorUserId }));
  publishRealtime(businessId, null, { kind: "order.updated", saleId });
}

export async function cancelOnlineOrderInTx(
  tx: Tx,
  businessId: number,
  saleId: number,
  reason?: string | null,
  actor: FulfillmentActor = {},
): Promise<void> {
  const [sale] = await tx
    .select({ status: sales.status, fulfillmentStatus: sales.fulfillmentStatus, pickupStorefrontId: sales.pickupStorefrontId,codConfirmBy:sales.codConfirmBy,gatewayExpiresAt:sales.gatewayExpiresAt })
    .from(sales)
    .where(and(eq(sales.id, saleId), eq(sales.businessId, businessId)))
    .for("update");
  if (!sale) throw new NotFoundError("Order not found.");
  const isPickup = sale.pickupStorefrontId !== null;
  if (sale.status === "cancelled" && (isPickup || sale.codConfirmBy || sale.gatewayExpiresAt)) return;
  if(sale.codConfirmBy && !reason?.trim()) throw new BadRequestError("Enter a rejection reason.");
  if (sale.status !== "pending") throw new ConflictError(`Order is ${sale.status}; only pending orders can be cancelled.`);
  await tx.execute(sql`with released as (delete from coupon_redemptions r using storefront_attribution a where a.sale_id=r.sale_id and r.sale_id=${saleId} and r.business_id=${businessId} and a.coupon_id=r.coupon_id returning r.coupon_id)
    update coupons set used_count=greatest(0,used_count-1) where business_id=${businessId} and id in(select coupon_id from released)`);
  if(sale.gatewayExpiresAt) await tx.update(onlineOrderPayments).set({status:"cancelled"}).where(and(eq(onlineOrderPayments.saleId,saleId),eq(onlineOrderPayments.status,"pending")));
  await releaseReservationsForSaleInTx(tx, businessId, saleId);
  await tx.update(sales).set({ status: "cancelled", ...(isPickup && { pickupCode: null, fulfillmentStatus: "unfulfilled" as const }) })
    .where(eq(sales.id, saleId));
  await recordOrderEventInTx(tx, {
    businessId, saleId, eventType: "cancelled", previousStatus: isPickup ? sale.fulfillmentStatus : "pending", newStatus: "cancelled",
    actorType: actor.actorType ?? "user", actorUserId: actor.actorUserId ?? null, note: reason ?? null,
  });
  await emitWebhookEventInTx(tx, businessId, "order.cancelled", { orderId: saleId, reason: reason ?? null });
}


// ---------------------------------------------------------------------------
// Unified order management (Phase 9.5) — all channels, one view
// ---------------------------------------------------------------------------

export interface UnifiedOrderRow {
  id: number;
  invoiceNumber: string;
  originStorefrontId: number | null;
  counterDelivery: boolean;
  channel: "pos" | "woocommerce" | "custom_storefront" | "offline";
  status: "pending" | "completed" | "held" | "cancelled" | "refunded";
  paymentStatus: "paid" | "unpaid" | "partial";
  fulfillmentStatus: FulfillmentState;
  finalTotal: number | null;
  externalOrderNumber: string | null;
  customerName: string | null;
  locationName: string | null;
  pickupExpiresAt: Date | null;
  codConfirmBy:Date|null; gatewayExpiresAt:Date|null;
  createdAt: Date | null;
  itemsCount: number;
  /** Current fulfillment owner (migration 0088); null = unassigned. */
  assignedToUserId: number | null;
  assignedToName: string | null;
}

export interface UnifiedOrderFilters {
  queue?:WorkQueue|undefined;
  accessible?:number[]|undefined;
  storefrontId?: StoreFilter;
  channel?: "pos" | "counter_delivery" | "woocommerce" | "custom_storefront" | undefined;
  includeCounter?: boolean;
  status?: string | undefined;
  fulfillmentStatus?: string | undefined;
  search?: string | undefined;
  locationId?: number | undefined;
  /** Assignment filter: a user id, "unassigned", or undefined = everyone. */
  assignee?: number | "unassigned" | undefined;
  /** ISO dates (YYYY-MM-DD), inclusive. */
  from?: string | undefined;
  to?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

export async function listUnifiedOrders(
  businessId: number,
  filters: UnifiedOrderFilters,
): Promise<{ orders: UnifiedOrderRow[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 25));

  const conditions = [
    eq(sales.businessId, businessId),
    filters.includeCounter ? sql`${sales.status} <> 'held'` : fulfillmentOrderScope(),
  ];
  if(filters.queue) conditions.push(queueWhere[filters.queue]);
  if(filters.accessible) conditions.push(inArray(sales.locationId,filters.accessible));
  if (filters.channel) {
    if (filters.includeCounter && filters.channel === "pos") {
      conditions.push(inArray(sales.channel, ["pos", "offline"]));
    } else {
      conditions.push(filters.channel === "counter_delivery" ? eq(sales.counterDelivery, true) : eq(sales.channel, filters.channel));
    }
  }
  if (
    filters.status &&
    ["pending", "completed", "held", "cancelled", "refunded"].includes(
      filters.status,
    )
  ) {
    conditions.push(
      eq(
        sales.status,
        filters.status as "pending" | "completed" | "held" | "cancelled" | "refunded",
      ),
    );
  }
  if (
    filters.fulfillmentStatus &&
    FULFILLMENT_STATES.includes(
      filters.fulfillmentStatus as FulfillmentState,
    )
  ) {
    conditions.push(
      eq(sales.fulfillmentStatus, filters.fulfillmentStatus as FulfillmentState),
    );
  }
  if (filters.locationId) {
    conditions.push(eq(sales.locationId, filters.locationId));
  }
  if (filters.assignee === "unassigned") {
    conditions.push(sql`${sales.assignedToUserId} IS NULL`);
  } else if (typeof filters.assignee === "number") {
    conditions.push(eq(sales.assignedToUserId, filters.assignee));
  }
  const scoped = storeScope(filters.storefrontId);
  if (scoped) conditions.push(scoped);
  if (filters.from || filters.to) {
    const tz = await getBusinessTimezone(db, businessId);
    conditions.push(orderWindow(sql`${sales.createdAt}`, tz, filters.from, filters.to)!);
  }
  if (filters.search) {
    conditions.push(
      or(
        ilike(sales.invoiceNumber, `%${filters.search}%`),
        ilike(sales.externalOrderNumber, `%${filters.search}%`),
        ilike(sales.externalOrderId, `%${filters.search}%`),
      )!,
    );
  }

  const rows = await db
    .select({
      id: sales.id,
      invoiceNumber: sales.invoiceNumber,
      originStorefrontId: sales.originStorefrontId,
      channel: sales.channel,
      counterDelivery: sales.counterDelivery,
      status: sales.status,
      paymentStatus: sales.paymentStatus,
      fulfillmentStatus: sales.fulfillmentStatus,
      finalTotal: sales.finalTotal,
      externalOrderNumber: sales.externalOrderNumber,
      customerName: sql<string | null>`coalesce(${customers.name}, ${sales.shippingName})`,
      locationName: locations.name,
      pickupExpiresAt: sales.pickupExpiresAt, codConfirmBy:sales.codConfirmBy,gatewayExpiresAt:sales.gatewayExpiresAt,
      createdAt: sales.createdAt,
      itemsCount: sql<number>`(select coalesce(sum(${saleItems.quantity}), 0)::int from ${saleItems} where ${saleItems.saleId} = ${sales.id})`,
      assignedToUserId: sales.assignedToUserId,
      assignedToName: users.fullName,
    })
    .from(sales)
    .leftJoin(customers, eq(customers.id, sales.customerId))
    .leftJoin(locations, eq(locations.id, sales.locationId))
    .leftJoin(users, eq(users.id, sales.assignedToUserId))
    .where(and(...conditions))
    .orderBy(desc(sales.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const [totalRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sales)
    .where(and(...conditions));

  return {
    orders: rows,
    total: totalRow?.n ?? 0,
    page,
    pageSize,
  };
}

export interface OrderDetail {
  id: number;
  invoiceNumber: string;
  originStorefrontId: number | null;
  counterDelivery: boolean;
  channel: string;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  subtotal: number | null;
  discount: number | null;
  vat: number | null;
  finalTotal: number | null;
  dueAmount: number | null;
  refundDeliveryOnFullReturn: boolean;
  deliveryFee: number | null;
  note: string | null;
  externalOrderId: string | null;
  externalOrderNumber: string | null;
  customerName: string | null;
  customerPhone: string | null;
  customerEmail: string | null;
  locationName: string | null;
  pickupExpiresAt: Date | null;
  codConfirmBy:Date|null; gatewayExpiresAt:Date|null;
  /** Current fulfillment owner (migration 0088); null = unassigned. */
  assignedToUserId: number | null;
  assignedToName: string | null;
  assignedAt: Date | null;
  /** Order-time shipping snapshot (falls back to the customer in the UI). */
  shippingName: string | null;
  shippingPhone: string | null;
  shippingAddress: string | null;
  shippingCity: string | null;
  shippingArea: string | null;
  deliveryInstructions: string | null;
  createdAt: Date | null;
  items: {
    id: number;
    variantId: number;
    sku: string;
    productName: string;
    variantOptions: string;
    variantName: string;
    quantity: number;
    returnedQuantity: number;
    trackingType: string | null;
    sellingPrice: number;
    lineTotal: number;
  }[];
}

export async function getOrderDetail(
  businessId: number,
  orderId: number,
  includeCounter = false,
): Promise<OrderDetail> {
  const [order] = await db
    .select({
      id: sales.id,
      invoiceNumber: sales.invoiceNumber,
      originStorefrontId: sales.originStorefrontId,
      channel: sales.channel,
      counterDelivery: sales.counterDelivery,
      status: sales.status,
      paymentStatus: sales.paymentStatus,
      fulfillmentStatus: sales.fulfillmentStatus,
      subtotal: sales.subtotal,
      discount: sales.discount,
      vat: sales.vat,
      finalTotal: sales.finalTotal,
      dueAmount: sales.dueAmount,
      deliveryFee: sales.deliveryFee,
      refundDeliveryOnFullReturn: sales.refundDeliveryOnFullReturn,
      note: sales.note,
      externalOrderId: sales.externalOrderId,
      externalOrderNumber: sales.externalOrderNumber,
      customerName: sql<string | null>`coalesce(${customers.name}, ${sales.shippingName})`,
      customerPhone: sql<string | null>`coalesce(${sales.shippingPhone}, ${customers.phone})`,
      customerEmail: sql<string | null>`coalesce(${sales.shippingEmail}, ${customers.email})`,
      locationName: locations.name,
      pickupExpiresAt: sales.pickupExpiresAt, codConfirmBy:sales.codConfirmBy,gatewayExpiresAt:sales.gatewayExpiresAt,
      assignedToUserId: sales.assignedToUserId,
      assignedToName: users.fullName,
      assignedAt: sales.assignedAt,
      shippingName: sales.shippingName,
      shippingPhone: sales.shippingPhone,
      shippingAddress: sales.shippingAddress,
      shippingCity: sales.shippingCity,
      shippingArea: sales.shippingArea,
      deliveryInstructions: sales.deliveryInstructions,
      createdAt: sales.createdAt,
    })
    .from(sales)
    .leftJoin(customers, eq(customers.id, sales.customerId))
    .leftJoin(locations, eq(locations.id, sales.locationId))
    .leftJoin(users, eq(users.id, sales.assignedToUserId))
    .where(and(eq(sales.id, orderId), eq(sales.businessId, businessId),
      includeCounter ? sql`${sales.status} <> 'held'` : fulfillmentOrderScope()));
  if (!order) throw new NotFoundError("Order not found.");

  const items = await db
    .select({
      id: saleItems.id,
      variantId: saleItems.variantId,
      sku: productVariants.sku,
      productName: products.name,
      quantity: saleItems.quantity,
      returnedQuantity: sql<number>`COALESCE((SELECT SUM(${saleRefundItems.quantity})
        FROM ${saleRefundItems} WHERE ${saleRefundItems.saleItemId} = ${saleItems.id}
        AND ${saleRefundItems.businessId} = ${saleItems.businessId}), 0)::float8`,
      trackingType: products.trackingType,
      assignedSerials:sql<string[]>`array(select serial_number from serial_numbers where sale_item_id=${saleItems.id} order by id)`,
      sellingPrice: saleItems.sellingPrice,
      lineTotal: saleItems.lineTotal,
    })
    .from(saleItems)
    .innerJoin(
      productVariants,
      eq(productVariants.id, saleItems.variantId),
    )
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(eq(saleItems.saleId, orderId));

  // Option labels batched per distinct variant (a join would fan out rows).
  const variantIds = [...new Set(items.map((item) => item.variantId))];
  let optionsByVariant = new Map<number, string[]>();
  if (variantIds.length > 0) {
    const optRows = await db
      .select({
        variantId: variantValues.variantId,
        value: variantOptions.value,
      })
      .from(variantValues)
      .innerJoin(variantOptions, eq(variantValues.optionId, variantOptions.id))
      .where(inArray(variantValues.variantId, variantIds))
      .orderBy(asc(variantValues.optionId));
    optionsByVariant = foldVariantOptionRows(optRows);
  }

  return {
    ...order,
    items: items.map((item) => ({
      ...item,
      variantOptions: variantOptionsFromMap(optionsByVariant, item.variantId),
      variantName: variantNameFromMap(optionsByVariant, item.variantId, item.productName),
    })),
  };
}

/**
 * Forward-only fulfillment workflow (module two §6). Forward skips stay
 * allowed (a courier order may go straight from packed to shipped); backward
 * moves and no-ops are rejected. Return states (return_requested,
 * partially_returned, returned) are set ONLY by the refund flow.
 */
export const FULFILLMENT_TRANSITIONS: Record<string, FulfillmentState[]> = {
  unfulfilled: ["confirmed", "processing", "packed", "ready_to_ship", "shipped", "delivered"],
  confirmed: ["processing", "packed", "ready_to_ship", "shipped", "delivered"],
  processing: ["packed", "ready_to_ship", "shipped", "delivered"],
  packed: ["ready_to_ship", "shipped", "delivered"],
  ready_to_ship: ["shipped", "delivered"],
  shipped: ["delivered"],
  delivered: [],
  return_requested: ["partially_returned", "returned"],
  partially_returned: ["returned"],
  returned: [],
};

export type FulfillmentState =
  | "unfulfilled"
  | "confirmed"
  | "processing"
  | "packed"
  | "ready_to_ship"
  | "shipped"
  | "delivered"
  | "return_requested"
  | "partially_returned"
  | "returned"
  | "ready_for_pickup"
  | "picked_up";

export const FULFILLMENT_STATES: FulfillmentState[] = [
  "unfulfilled",
  "confirmed",
  "processing",
  "packed",
  "ready_to_ship",
  "shipped",
  "delivered",
  "return_requested",
  "partially_returned",
  "returned",
  "ready_for_pickup",
  "picked_up",
];

/** Workflow states reachable through the public transition endpoint — return
 * states are reserved for the refund flow. */
export const WORKFLOW_FULFILLMENT_STATES: FulfillmentState[] = [
  "confirmed",
  "processing",
  "packed",
  "ready_to_ship",
  "shipped",
  "delivered",
];

export interface FulfillmentActor {
  actorUserId?: number | null | undefined;
  actorType?: "user" | "system" | "integration" | undefined;
  actorLabel?: string | null | undefined;
}

/**
 * Shared transition guard: locks the sale row, validates the transition, and
 * writes the timeline event. Callers that already hold a transaction MUST
 * pass it; standalone callers use `applyFulfillmentTransition`.
 */
export async function applyFulfillmentTransitionInTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  businessId: number,
  orderId: number,
  next: FulfillmentState,
  actor: FulfillmentActor = {},
): Promise<void> {
  const [sale] = await tx
    .select({
      id: sales.id,
      status: sales.status,
      fulfillmentStatus: sales.fulfillmentStatus,
      channel: sales.channel,
      counterDelivery: sales.counterDelivery,
      locationId: sales.locationId,
      originStorefrontId: sales.originStorefrontId,
      pickupStorefrontId: sales.pickupStorefrontId,
    })
    .from(sales)
    .where(and(eq(sales.id, orderId), eq(sales.businessId, businessId)))
    .for("update");
  if (!sale) throw new NotFoundError("Order not found.");
  if (sale.pickupStorefrontId !== null) throw new ConflictError("Use the pickup workflow for this order.");
  if (!isFulfillmentOrder(sale)) {
    throw new BadRequestError(
      "This sale is fulfilled at the counter.",
    );
  }
  if (sale.status !== "completed") {
    throw new ConflictError("Only completed orders can be fulfilled.");
  }
  const allowed = FULFILLMENT_TRANSITIONS[sale.fulfillmentStatus] ?? [];
  if (!allowed.includes(next)) {
    throw new ConflictError(
      `Cannot move fulfillment from ${sale.fulfillmentStatus} to ${next}.`,
    );
  }
  if (next === "shipped" || next === "delivered") {
    const [linked] = await tx.select({ provider: saleShipments.courierProvider, dispatchedAt: saleShipments.shipmentDate })
      .from(saleShipments).where(and(eq(saleShipments.businessId, businessId), eq(saleShipments.saleId, orderId)));
    if (linked?.provider && (!linked.dispatchedAt || (next === "delivered" && sale.fulfillmentStatus !== "shipped"))) {
      throw new ConflictError("Record courier handoff before advancing this shipment.");
    }
  }
  await tx
    .update(sales)
    .set({ fulfillmentStatus: next })
    .where(eq(sales.id, orderId));
  if (next === "delivered" || next === "picked_up") await releaseEligibleInvoiceCommissionInTx(tx, businessId, orderId);
  await recordOrderEventInTx(tx, {
    businessId,
    saleId: orderId,
    eventType: next,
    previousStatus: sale.fulfillmentStatus,
    newStatus: next,
    actorType: actor.actorType ?? "user",
    actorUserId: actor.actorUserId ?? null,
    actorLabel: actor.actorLabel ?? null,
  });
  // Portal screens refresh via SSE; business webhooks carry shipped/delivered.
  publishRealtime(businessId, null, { kind: "order.updated", saleId: orderId });
  if (next === "shipped" || next === "delivered") {
    await emitWebhookEventInTx(tx, businessId, `order.${next}`, {
      orderId,
      previousStatus: sale.fulfillmentStatus,
    });
  }
}

export async function applyFulfillmentTransition(
  businessId: number,
  orderId: number,
  next: FulfillmentState,
  actor: FulfillmentActor = {},
): Promise<void> {
  await db.transaction((tx) =>
    applyFulfillmentTransitionInTx(tx, businessId, orderId, next, actor),
  );
  // Post-commit: mirror shipped/delivered back to the WooCommerce origin
  // when the order came from there (best-effort, never blocks the portal).
  if (next === "shipped" || next === "delivered") {
    void pushFulfillmentToWoocommerce(businessId, orderId, next);
  }
}

/** COD / unpaid online orders: record the collection as a real ledger row
 * and confirm the order. Payment status is derived from the ledger, never
 * from the fulfillment state (module two §5.4). */
export async function markOnlineOrderPaid(
  businessId: number,
  orderId: number,
  options: {
    amount?: number | undefined;
    method?: string | undefined;
    reference?: string | null | undefined;
    /** Processor fee for this collection, as recorded by the business. */
    gatewayFee?: number | undefined;
    actorUserId?: number | null | undefined;
  } = {},
): Promise<void> {
  const method = options.method ?? "cash";
  if (
    !["cash", "bangla_qr", "card", "sslcommerz"].includes(method)
  ) {
    throw new BadRequestError(
      "Collection method must be cash, bangla_qr, card or sslcommerz.",
    );
  }
  await db.transaction(async (tx) => {
    const [sale] = await tx
      .select({
        id: sales.id,
        status: sales.status,
        channel: sales.channel,codConfirmBy:sales.codConfirmBy,gatewayExpiresAt:sales.gatewayExpiresAt,
        dueAmount: sales.dueAmount,
        customerId: sales.customerId,
        locationId: sales.locationId,
      })
      .from(sales)
      .where(and(eq(sales.id, orderId), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale) throw new NotFoundError("Order not found.");
    if (sale.codConfirmBy || sale.gatewayExpiresAt) throw new ConflictError("Use the required confirmation or payment workflow.");
    if (sale.channel === "pos") {
      throw new BadRequestError("POS sales are paid at the counter.");
    }
    if (sale.status !== "pending") {
      throw new ConflictError(
        `Only pending orders can be marked paid (order is ${sale.status}).`,
      );
    }
    const amount = roundMoney(options.amount ?? Number(sale.dueAmount ?? 0));
    if (amount <= 0) {
      throw new BadRequestError("Collection amount must be positive.");
    }
    if (amount !== roundMoney(Number(sale.dueAmount ?? 0))) {
      throw new BadRequestError("Marking the order paid requires the full outstanding amount.");
    }
    const gatewayFee = roundMoney(options.gatewayFee ?? 0);
    if (gatewayFee < 0) {
      throw new BadRequestError("Gateway fee cannot be negative.");
    }
    // The collection becomes a first-class payment row — COD money-in is
    // tracked in the SAME ledger as gateway captures (audit gap closed).
    const [payment] = await tx.insert(salePayments).values({
      businessId,
      saleId: orderId,
      customerId: sale.customerId ?? null,
      amount,
      paymentMethod: method,
      reference: options.reference ?? null,
      gatewayFee,
      notes: "Online order payment collection",
    }).returning({ id: salePayments.id });
    if (method === "cash") {
      await recordDueCollectionInTx(tx, businessId, options.actorUserId ?? null, sale.locationId,
        amount, payment!.id, null, orderId);
    }
    await recordOrderEventInTx(tx, {
      businessId,
      saleId: orderId,
      eventType: "payment_recorded",
      actorType: "user",
      actorUserId: options.actorUserId ?? null,
      note: `${method} — ${amount.toFixed(2)}`,
      metadata: { method, amount },
    });
    await confirmOnlineOrderInTx(tx, businessId, orderId);
  });
}

export async function updateFulfillmentStatus(
  businessId: number,
  orderId: number,
  next: FulfillmentState,
  actor: FulfillmentActor = {},
): Promise<void> {
  return applyFulfillmentTransition(businessId, orderId, next, actor);
}

// ---------------------------------------------------------------------------
// Orders dashboard summary (module one §4.1) — honest KPI counts. All figures
// are computed server-side over the same filters as the list.
// ---------------------------------------------------------------------------

export interface OrdersSummary {
  total: number;
  /** status='pending' — awaiting confirmation. */
  newOrders: number;
  confirmed: number;
  processing: number;
  packed: number;
  readyToShip: number;
  readyForPickup: number;
  pickedUp: number;
  shipped: number;
  delivered: number;
  cancelled: number;
  /** return_requested + partially_returned + returned. */
  returnRequests: number;
  /** status='completed' (confirmed onward, not cancelled). */
  completed: number;
  /** Σ final_total of completed orders — order value, NOT cash collected. */
  grossSales: number;
  /** Σ refund_total of refunds against online orders in range. */
  refundedTotal: number;
  /** grossSales − refundedTotal. */
  netSales: number;
  /** Completed orders still carrying a due (COD uncollected / partial). */
  unpaidCount: number;
  /** Open orders (completed, not delivered/returned) with no assignee. */
  unassignedCount: number;
}

export async function getOrdersSummary(
  businessId: number,
  filters: Omit<
    UnifiedOrderFilters,
    "status" | "fulfillmentStatus" | "search" | "page" | "pageSize" | "assignee"
  > = {},
): Promise<OrdersSummary> {
  const conditions = [
    eq(sales.businessId, businessId),
    fulfillmentOrderScope(),
  ];
  if(filters.accessible) conditions.push(inArray(sales.locationId,filters.accessible));
  if (filters.channel) conditions.push(filters.channel === "counter_delivery" ? eq(sales.counterDelivery, true) : eq(sales.channel, filters.channel));
  if (filters.locationId) conditions.push(eq(sales.locationId, filters.locationId));
  const tz = await getBusinessTimezone(db, businessId);
  const scoped = storeScope(filters.storefrontId);
  if (scoped) conditions.push(scoped);
  if (filters.from || filters.to) conditions.push(orderWindow(sql`${sales.createdAt}`, tz, filters.from, filters.to)!);

  const [orderStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      newOrders: sql<number>`count(*) filter (where ${sales.status} = 'pending' and ${sales.fulfillmentStatus} <> 'ready_for_pickup')::int`,
      confirmed: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'confirmed' and ${sales.status} = 'completed')::int`,
      processing: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'processing' and ${sales.status} = 'completed')::int`,
      packed: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'packed' and ${sales.status} = 'completed')::int`,
      readyToShip: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'ready_to_ship' and ${sales.status} = 'completed')::int`,
      readyForPickup: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'ready_for_pickup' and ${sales.status} = 'pending')::int`,
      pickedUp: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'picked_up' and ${sales.status} = 'completed')::int`,
      shipped: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'shipped' and ${sales.status} = 'completed')::int`,
      delivered: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} = 'delivered' and ${sales.status} = 'completed')::int`,
      cancelled: sql<number>`count(*) filter (where ${sales.status} = 'cancelled')::int`,
      returnRequests: sql<number>`count(*) filter (where ${sales.fulfillmentStatus} in ('return_requested','partially_returned','returned'))::int`,
      completed: sql<number>`count(*) filter (where ${sales.status} = 'completed')::int`,
      grossSales: sql<number>`coalesce(sum(${sales.finalTotal}) filter (where ${sales.status} in ('completed','refunded')), 0)::float8`,
      unpaidCount: sql<number>`count(*) filter (where ${sales.status} = 'completed' and ${sales.paymentStatus} <> 'paid')::int`,
      unassignedCount: sql<number>`count(*) filter (
        where ${sales.status} = 'completed'
          and ${sales.assignedToUserId} IS NULL
          and ${sales.fulfillmentStatus} NOT IN ('delivered', 'picked_up', 'returned', 'partially_returned')
      )::int`,
    })
    .from(sales)
    .where(and(...conditions));

  const [refundStats] = await db
    .select({
      refundedTotal: sql<number>`coalesce(sum(${saleRefunds.refundTotal}), 0)::float8`,
    })
    .from(saleRefunds)
    .innerJoin(sales, eq(sales.id, saleRefunds.saleId))
    .where(
      and(
        eq(sales.businessId, businessId),
        fulfillmentOrderScope(),
        filters.channel === "counter_delivery" ? eq(sales.counterDelivery, true) : filters.channel ? eq(sales.channel, filters.channel) : undefined,
        storeScope(filters.storefrontId),
        filters.accessible?inArray(sales.locationId,filters.accessible):undefined,
        filters.locationId ? eq(sales.locationId, filters.locationId) : undefined,
        orderWindow(sql`${saleRefunds.createdAt}`, tz, filters.from, filters.to),
      ),
    );

  const grossSales = orderStats?.grossSales ?? 0;
  const refundedTotal = refundStats?.refundedTotal ?? 0;
  return {
    total: orderStats?.total ?? 0,
    newOrders: orderStats?.newOrders ?? 0,
    confirmed: orderStats?.confirmed ?? 0,
    processing: orderStats?.processing ?? 0,
    packed: orderStats?.packed ?? 0,
    readyToShip: orderStats?.readyToShip ?? 0,
    readyForPickup: orderStats?.readyForPickup ?? 0,
    pickedUp: orderStats?.pickedUp ?? 0,
    shipped: orderStats?.shipped ?? 0,
    delivered: orderStats?.delivered ?? 0,
    cancelled: orderStats?.cancelled ?? 0,
    returnRequests: orderStats?.returnRequests ?? 0,
    completed: orderStats?.completed ?? 0,
    grossSales: Math.round(grossSales * 100) / 100,
    refundedTotal: Math.round(refundedTotal * 100) / 100,
    netSales: Math.round((grossSales - refundedTotal) * 100) / 100,
    unpaidCount: orderStats?.unpaidCount ?? 0,
    unassignedCount: orderStats?.unassignedCount ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Order assignment (Flexible Operating Model Phase 3, migration 0088)
// ---------------------------------------------------------------------------

/**
 * Active members of the business who can own a fulfillment task. Gated by
 * orders.assign at the route — this exists so the assignee picker does not
 * require users.view (a picker needs names, not the staff admin).
 */
function assignableAt(branches: number[]) {
  if (!branches.length) return sql`false`;
  return sql`(exists (select 1 from roles r where r.id=${businessMemberships.roleId} and r.slug='owner' and r.is_system)
    or exists (select 1 from user_location_assignments a
      where a.business_id=${businessMemberships.businessId} and a.user_id=${businessMemberships.userId}
      and a.location_id in (${sql.join(branches.map(id => sql`${id}`), sql`,`)})))`;
}

export async function listAssignableStaff(
  businessId: number,
  branches: number[],
): Promise<{ id: number; fullName: string; email: string }[]> {
  return db
    .select({
      id: users.id,
      fullName: users.fullName,
      email: users.email,
    })
    .from(businessMemberships)
    .innerJoin(users, eq(users.id, businessMemberships.userId))
    .where(
      and(
        eq(businessMemberships.businessId, businessId),
        eq(businessMemberships.status, "active"),
        assignableAt(branches),
      ),
    )
    .orderBy(asc(users.fullName));
}

/**
 * Assigns (or reassigns/unassigns) an online order to an employee. The
 * assignee must be an ACTIVE member of the same business — the client-supplied
 * user id is never trusted beyond that. The previous assignee is preserved in
 * the append-only timeline event, so reassignment keeps its full history.
 * Cancellation of a user's account sets the column NULL via ON DELETE SET
 * NULL (unassigned, never orphaned).
 */
export async function assignOnlineOrder(
  businessId: number,
  orderId: number,
  assigneeUserId: number | null,
  actorUserId: number | null,
  accessibleBranches: number[],
): Promise<{ id: number; assignedToUserId: number | null }> {
  return db.transaction(async (tx) => {
    const [sale] = await tx
      .select({
        id: sales.id,
        locationId: sales.locationId,
        status: sales.status,
        channel: sales.channel,
        counterDelivery: sales.counterDelivery,
        fulfillmentStatus: sales.fulfillmentStatus,
        assignedToUserId: sales.assignedToUserId,
      })
      .from(sales)
      .where(and(eq(sales.id, orderId), eq(sales.businessId, businessId)))
      .for("update");
    if (!sale?.locationId || !accessibleBranches.includes(sale.locationId)) {
      throw new NotFoundError("Order not found.");
    }
    if (!isFulfillmentOrder(sale)) {
      throw new ConflictError(
        "Only orders in the fulfillment workflow can be assigned.",
      );
    }
    if (sale.status === "cancelled" || sale.status === "refunded") {
      throw new ConflictError(
        "Cancelled and refunded orders cannot be assigned.",
      );
    }

    if (assigneeUserId !== null) {
      const [assignee] = await tx
        .select({ id: users.id })
        .from(businessMemberships)
        .innerJoin(users, eq(users.id, businessMemberships.userId))
        .where(
          and(
            eq(businessMemberships.businessId, businessId),
            eq(businessMemberships.userId, assigneeUserId),
            eq(businessMemberships.status, "active"),
            assignableAt([sale.locationId]),
          ),
        )
        .limit(1);
      if (!assignee) {
        throw new BadRequestError(
          "Choose an active employee assigned to this order’s branch.",
        );
      }
    }

    const now = new Date();
    await tx
      .update(sales)
      .set({
        assignedToUserId: assigneeUserId,
        assignedAt: assigneeUserId !== null ? now : null,
        assignedByUserId: assigneeUserId !== null ? actorUserId : null,
      })
      .where(eq(sales.id, orderId));

    await recordOrderEventInTx(tx, {
      businessId,
      saleId: orderId,
      eventType:
        assigneeUserId === null
          ? "unassigned"
          : sale.assignedToUserId === null
            ? "assigned"
            : "reassigned",
      previousStatus: sale.fulfillmentStatus,
      newStatus: sale.fulfillmentStatus,
      actorUserId,
      metadata: {
        assigneeUserId,
        previousAssigneeUserId: sale.assignedToUserId,
      },
    });

    publishRealtime(businessId, null, { kind: "order.updated", saleId: orderId });
    return { id: orderId, assignedToUserId: assigneeUserId };
  });
}
import { calculateOnlineCommissionInTx } from "../commission/commission.online.js";
import { releaseEligibleInvoiceCommissionInTx } from "../commission/commission.service.js";

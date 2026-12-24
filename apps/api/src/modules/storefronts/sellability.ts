import { sql,and, eq, inArray } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { storefronts } from "../../db/schema/storefronts.js";
import { storefrontPaymentMethods } from "../../db/schema/storefrontPaymentMethods.js";
import { storefrontDeliveryZones } from "../../db/schema/storefrontDeliveryZones.js";
import { storefrontProductVisibility } from "../../db/schema/storefrontProductVisibility.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { locations } from "../../db/schema/locations.js";
import { env } from "../../config/env.js";
import { BadRequestError } from "../../utils/handleError.js";
import { getOnlineAvailability } from "../commerce/reservations.service.js";
import { getBomsForVariants } from "../bom/bom.service.js";
import { resolvePriceListLines } from "../pricing/priceLists.service.js";

type Reader = Pick<typeof db, "select" | "execute">;
// A failed session temporarily suppresses the affected checkout option on this worker.
const retryAfter = new Map<number, number>();
export function recordGatewayFailure(storeId: number) {
  retryAfter.set(storeId, Date.now() + 60000);
}
export function gatewayAvailable(storeId: number) {
  if ((retryAfter.get(storeId) ?? 0) > Date.now()) return false;
  retryAfter.delete(storeId);
  if (env.paymentProvider === "mock") return process.env.NODE_ENV === "test";
  return (
    !!(env.sslcommerzStoreId && env.sslcommerzStorePassword) &&
    !(process.env.NODE_ENV === "production" && env.sslcommerzSandbox)
  );
}

export const normalizeArea = (area: string) =>
  area.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

export async function purchasePaths(storeId: number, reader: Reader = db) {
  const [store] = await reader
    .select({
      businessId: storefronts.businessId,
      refundDeliveryOnFullReturn: storefronts.refundDeliveryOnFullReturn,
      serialSalesEnabled:storefronts.serialSalesEnabled,
      status: storefronts.status,
      pickup: storefronts.storePickupEnabled,
      mode: businesses.mode,
      businessStatus: businesses.status,
    })
    .from(storefronts)
    .innerJoin(businesses, eq(businesses.id, storefronts.businessId))
    .where(eq(storefronts.id, storeId));
  if (!store) throw new BadRequestError("Store not found.");
  const saved = await reader
      .select()
      .from(storefrontPaymentMethods)
      .where(eq(storefrontPaymentMethods.storefrontId, storeId));
  const active = await reader
      .select()
      .from(storefrontDeliveryZones)
      .where(
        and(
          eq(storefrontDeliveryZones.storefrontId, storeId),
          eq(storefrontDeliveryZones.isActive, true),
        ),
      );
  const branches = await reader
      .select()
      .from(locations)
      .where(
        and(
          eq(locations.businessId, store.businessId),

          eq(locations.status, "active"),
        ),
      );
  const allowed =
    store.mode !== "physical_only" &&
    store.businessStatus === "active" &&
    (store.status === "published" || store.status === "draft");
  const settings = saved.find(m=>m.method==="cod")?.config ?? {};
  const rules=(settings.pickupBranches??[]) as {id:number;open:string;cutoff:string;capacity:number}[];
  const branch=branches.find(b=>b.isDefault);
  const pickupBranches=branches.filter(b=>b.locationType==="store"&&(rules.length?rules.some(r=>r.id===b.id):b.isDefault)).map(b=>({id:b.id,name:b.name,address:b.address,city:b.city,rule:rules.find(r=>r.id===b.id)}));
  const pickupInfo = {
    hours:String(settings.pickupHours ?? ""),instructions:String(settings.pickupInstructions ?? ""),
    preparationMinutes:Number(settings.preparationMinutes ?? 30),
    holdHours:Number(settings.holdHours ?? 24),readyHours:Number(settings.readyHours ?? 48)
  };
  const confirmation = {
    mode:String(settings.confirmation ?? "automatic"),minutes:Number(settings.confirmMinutes ?? 30),
    threshold:Number(settings.confirmThreshold ?? 0)
  };
  const gatewayDown =
    saved.some((m) => m.enabled && m.method === "sslcommerz") && !gatewayAvailable(storeId);
  const methods = saved.length
    ? saved
        .filter((m) => m.enabled && (m.method === "cod" || (m.method === "sslcommerz" && !gatewayDown)))
        .map(({ method, label }) => ({ method, label }))
    : [{ method: "cod" as const, label: null }];
  const zones = active.filter(
    (z) =>
      (!z.branchId||branches.some(b=>b.id===z.branchId)) && z.areas.some((a) => normalizeArea(a)) &&
      z.rate >= 0 &&
      (z.freeThreshold == null || z.freeThreshold >= 0) &&
      (z.estimatedDaysMin == null ||
        z.estimatedDaysMax == null ||
        z.estimatedDaysMin <= z.estimatedDaysMax),
  );
  const pickup =
    allowed &&
    pickupBranches.length>0 &&
    store.pickup &&
    saved.some((m) => m.method === "cod" && m.enabled && m.config.cashAtPickup === true);
  const delivery = !!(allowed && branch && zones.length && methods.length);
  return {
    ...store,
    storeId,
    branch,branches,pickupBranches,
    allowed,
    gatewayDown, pickupInfo,confirmation,
    legacy: !saved.length,
    methods,
    zones,
    delivery,
    pickupEnabled: store.pickup,
    pickup,
  };
}
export type Paths = Awaited<ReturnType<typeof purchasePaths>>;

export function requirePath(
  paths: Paths,
  pickup: boolean,
  method: string,
  zoneId?: number | null,
  city?: string | null,
  area?: string | null,
  thana?:string|null,
) {
  if (pickup) {
    if (!paths.pickup || method !== "cod")
      throw new BadRequestError("Cash at pickup is unavailable. Choose delivery if offered.");
    return;
  }
  if (!paths.methods.some((m) => m.method === method))
    throw new BadRequestError(
      "This payment option is unavailable. Refresh checkout to see current options.",
    );
  const district=normalizeArea(city??"");
  const rank=(areas:string[])=>Math.max(0,...areas.map(a=>{
    const v=normalizeArea(a);
    if(!v||!district)return 0;
    if(v===district+"/"+normalizeArea(area??"")&&area)return 6;
    if(v===normalizeArea(area??""))return 5;
    if(v===normalizeArea(thana??""))return 4;
    if(v===district)return 3;
    if(v==="outside dhaka"&&district!=="dhaka"&&district!=="ঢাকা")return 2;
    return v==="*"?1:0;
  }));
  const zone=paths.zones.filter(z=>rank(z.areas)>0).sort((a,b)=>rank(b.areas)-rank(a.areas)||a.id-b.id)[0];
  if(!paths.delivery||!zone||zone.id!==zoneId)
    throw new BadRequestError(zone?"Choose the matching delivery zone: "+zone.name:"Delivery unavailable here. Check your district and area or choose pickup.");
  return zone;
}

export function scheduled(){
 const meta=storefrontProductVisibility.merchandising;
 return sql`(coalesce((${meta}->>'start')::timestamptz,'-infinity')<=now() and coalesce((${meta}->>'end')::timestamptz,'infinity')>now())`;
}
export type Offer = {
  serial:boolean;
  source:string;
  id: number;
  productId: number;
  name: string;
  price: number;
  stock: number;
  delivery: boolean;
  pickup: boolean;
  reason: string | null;
  supported: boolean;
};
// Discovery can show availability at another configured branch. The checkout
// transaction always evaluates one explicit route and never adds branches together.
export async function offers(paths:Paths,scope:Parameters<typeof branchOffers>[1]={},reader:Reader=db){
 if(scope.cart&&!scope.discover)return branchOffers(paths,scope,reader);
 const ids=new Set<number>();
 if(paths.delivery)for(const z of paths.zones){const id=z.branchId??paths.branch?.id;if(id)ids.add(id)}
 if(paths.pickup)for(const b of paths.pickupBranches)ids.add(b.id);
 if(!ids.size)return branchOffers(paths,scope,reader);
 const result=new Map<number,Offer>();
 for(const id of [...ids].sort((a,b)=>a===paths.branch?.id?-1:b===paths.branch?.id?1:a-b)){
 const branch=paths.branches.find(b=>b.id===id);
 const delivery=paths.delivery&&paths.zones.some(z=>(z.branchId??paths.branch?.id)===id);
 const pickup=paths.pickup&&paths.pickupBranches.some(b=>b.id===id);
 const options=await branchOffers({...paths,delivery,pickup,branch},scope,reader);
 for(const [key,v] of options){
   const old=result.get(key);
   const preferred=old&&!old.reason&&old.stock>=v.stock?old:old&&!old.reason&&v.reason?old:v;
   result.set(key,{...preferred,delivery:v.delivery||!!old?.delivery,pickup:v.pickup||!!old?.pickup});
 }
 }
 return result;
}
async function branchOffers(
  paths: Paths,
  scope: {
    cart?: { variantId: number; quantity: number }[];
    productId?: number;
    variantIds?: number[];
    productIds?: number[];
    catalogReview?:boolean;discover?:boolean;
  } = {},
  reader: Reader = db,
) {
  const { businessId, branch } = paths;
  const rows = await reader
    .select({
      id: productVariants.id,
      productId: products.id,
      name: products.name,
      tracking: products.trackingType,
      price: productVariants.sellingPrice,
    })
    .from(products)
    .innerJoin(productVariants, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(products.businessId, businessId),
        eq(productVariants.businessId, businessId),
        eq(products.status, "active"),
        eq(productVariants.status, "active"),
        scope.variantIds && inArray(productVariants.id, scope.variantIds),
        scope.productIds && inArray(products.id, scope.productIds),
        scope.catalogReview?undefined:scope.productId !== undefined
          ? eq(products.id, scope.productId)
          : inArray(
              products.id,
              reader
                .select({ id: storefrontProductVisibility.productId })
                .from(storefrontProductVisibility)
                .where(
                  and(
                    eq(storefrontProductVisibility.storefrontId, paths.storeId),
                    eq(storefrontProductVisibility.published, true), scheduled(),
                  ),
                ),
            ),
      ),
    );
  const ids = rows.map((r) => r.id);
  const serialIds=rows.filter(r=>r.tracking==="serial"&&paths.serialSalesEnabled).map(r=>r.id);
  const serialStock=new Map<number,number>();
  if(branch&&serialIds.length){
    const counts=await reader.execute(sql`select variant_id,count(*)::int n from serial_numbers where business_id=${businessId} and location_id=${branch.id} and status='in_stock' and batch_id is not null and variant_id in (${sql.join(serialIds.map(i=>sql`${i}`),sql`,`)}) group by variant_id`);
    for(const r of counts.rows)serialStock.set(Number(r.variant_id),Number(r.n));
  }
  const boms = await getBomsForVariants(businessId, ids, reader);
  const parts = [...new Set([...boms.values()].flat().map((c) => c.componentVariantId))];
  const components = parts.length
    ? await reader
        .select({ id: productVariants.id, tracking: products.trackingType })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(
          and(
            inArray(productVariants.id, parts),
            eq(products.businessId, businessId),
            eq(products.status, "active"),
            eq(productVariants.status, "active"),
          ),
        )
    : [];
  const valid = new Set(components.filter((c) => c.tracking !== "serial").map((c) => c.id));
  const stock =
    branch && ids.length
      ? await getOnlineAvailability(businessId, branch.id, null, [...ids, ...parts], reader)
      : new Map<number, number>();
  // Multiple assembled items can draw on the same stock, including a component sold on its own.
  const demand = new Map<number, number>();
  for (const line of scope.cart ?? []) {
    const parts = boms.get(line.variantId);
    if (!parts) demand.set(line.variantId, (demand.get(line.variantId) ?? 0) + line.quantity);
    else
      for (const part of parts) {
        const units =
          Math.round(line.quantity * part.quantity * (1 + part.wastePercent / 100) * 100) / 100;
        demand.set(part.componentVariantId, (demand.get(part.componentVariantId) ?? 0) + units);
      }
  }
  const insufficient = (id: number) => (demand.get(id) ?? 0) > (stock.get(id) ?? 0) + 1e-8;
  const prices = rows.length
    ? await resolvePriceListLines(
        reader,
        { businessId, customerId: null, locationId: branch?.id ?? null, channel: "custom_storefront" },
        rows.map((r) => ({ variantId: r.id, quantity: 1, unitPrice: Number(r.price) })),
        { catalog: true },
      )
    : [];
  const result = new Map<number, Offer>();
  rows.forEach((r, i) => {
    const price = prices[i]?.unitPrice ?? Number(r.price);
    const bom = boms.get(r.id);
    let quantity = Math.floor(
      bom
        ? Math.min(
            ...bom.map(
              (c) => (stock.get(c.componentVariantId) ?? 0) / (c.quantity * (1 + c.wastePercent / 100)),
            ),
          )
        : (stock.get(r.id) ?? 0),
    );
    const serial=r.tracking==="serial";
    if(serial)quantity=Math.min(quantity,serialStock.get(r.id)??0);
    const unsupported =
      serial&&(!paths.serialSalesEnabled||!!bom||!paths.methods.some(m=>m.method==="cod"))
        ? "Serial tracking requires in-store sale"
        : bom?.some(c=>!Number.isInteger(Math.round(c.quantity*(1+c.wastePercent/100)*100)/100)) ? "Assembly needs fractional reservations"
        : bom?.some((c) => !valid.has(c.componentVariantId))
          ? "Check assembly components"
          : !(price > 0 && Number.isFinite(price))
            ? "Set a positive selling price"
            : null;
    const reason =
      unsupported ??
      (!branch
        ? "Activate the default location"
        : quantity < 1
          ? "Sold out"
          : (bom ? bom.some((c) => insufficient(c.componentVariantId)) : insufficient(r.id))
            ? "Reduce quantity in your cart"
            : !paths.delivery && (!paths.pickup || bom)
              ? bom
                ? "Assembly requires delivery"
                : "Checkout unavailable"
              : null);
    result.set(r.id, {
      id: r.id,
      productId: r.productId,
      name: r.name,
      price,serial,source:prices[i]?.source?.name??"POS",
      stock: quantity,
      delivery: !reason && paths.delivery,
      pickup: !reason && paths.pickup && !bom,
      reason,
      supported: !unsupported,
    });
  });
  return result;
}

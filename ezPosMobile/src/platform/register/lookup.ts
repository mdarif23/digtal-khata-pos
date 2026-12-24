import type { Variant, Customer, TrackingChoice, CustomerDetails, DeliveryZone } from "../cash";
import type { BundleOffer } from "@ezpos/pos-core";

export type RegisterCall = <T>(path: string, body?: unknown) => Promise<T>;

// The current till can enable tracking after a refresh. Read its capability
// on every lookup, without capturing a stale value from sign-in.
export function registerLookup(call: RegisterCall, trackingEnabled: () => boolean) {
  return {
    tracking: (variantId:number,kind:"batch"|"serial",q:string,after:number) =>
      call<{items:TrackingChoice[];more:boolean}>("tracking",{variantId,kind,q,after}),
    catalog: (q: string, scan = false, after = 0) =>
      call<{ items: Variant[]; more: boolean }>(
        "catalog?" +
          (scan ? "scan" : "q") +
          "=" +
          encodeURIComponent(q.trim()) +
          "&after=" +
          after + (trackingEnabled() ? "&tracked=1" : ""),
      ),
    quickItem: (shiftId:number,variantId:number)=>call<Variant>("quick",{action:"pick",shiftId,variantId}),
    customerDetails: (customerId:number,shiftId:number,before?:number) =>
      call<CustomerDetails>("customer",{customerId,shiftId,before}),
    repeatProduct: (customerId:number,shiftId:number,variantId:number) =>
      call<Variant>("customer",{customerId,shiftId,variantId}),
    customers: (q: string) =>
      call<Customer[]>("customers?q=" + encodeURIComponent(q.trim())),
    bundles: (shiftId:number) => call<BundleOffer[]>("bundles",{shiftId}),
    zones: (shiftId:number) => call<DeliveryZone[]>("delivery-zones",{shiftId}),
  };
}

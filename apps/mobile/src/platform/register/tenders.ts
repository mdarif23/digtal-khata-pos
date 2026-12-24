import type { Pending, Quote, Receipt, Row, journal } from "../cash";
import type { RegisterCall } from "./lookup";

export function registerTenders(
  call: RegisterCall,
  local: Pick<ReturnType<typeof journal>, "state" | "confirm" | "freeze" | "reject">,
  clear: () => void,
  rejectionReason: (error: unknown) => "expired" | "rejected" | undefined,
) {
  let writing = false;
  async function pay(p: Pending, first: boolean) {
    if (writing) throw Error("Check the current payment.");
    writing = true;
    try {
      const result = await call<Receipt>("pay", {
        value: p.value,
        signature: p.signature,
        cash: p.cash,
      });
      local.confirm(result);
      return result;
    } catch (e) {
      const reason = rejectionReason(e);
      if (reason && (first || reason === "expired")) local.reject(p.key);
      throw e;
    } finally {
      writing = false;
    }
  }

  return {
    quote: (shiftId: number, customerId: number | null, rows: Row[], pricing:import("@ezpos/pos-core").BasketPricing={},extras:import("../cash").SaleExtras={}) =>
      call<Quote>("quote", {
        ...extras,
        ...pricing,
        shiftId,
        customerId,
        items: rows.map((r) => ({
          variantId: r.variantId,
          quantity: r.quantity,
          uomConversionId: r.unit.id,
          ...(r.unit.id && (r.batchId || r.serialNumbers?.length) && {trackedPackSize:r.unit.factor}),
          ...(r.priceOverride && {priceOverride:r.priceOverride}),
          ...(r.discount ? {discount:r.discount} : {}),
          ...(r.batchId ? {batchId:r.batchId} : {}),
          ...(r.batchScan && {batchScan:r.batchScan}),
          ...(r.serialNumbers ? {serialNumbers:r.serialNumbers} : {}),
        })),
      }),
    charge: (quote: Quote, cash: number) => {
      clear();
      return pay(local.freeze(quote, cash), true);
    },
    retry: () => {
      const p = local.state();
      if (!p) throw Error("Check the saved receipt.");
      return pay(p, false);
    },
  };
}

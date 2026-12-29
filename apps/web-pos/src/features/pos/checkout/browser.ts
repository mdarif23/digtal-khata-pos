import { createCheckout, hasCashTender, offlineDemand, rejectedCheckout, type CheckoutServices, type CheckoutStatus } from "@ezpos/pos-core";
import { isAxiosError } from "axios";
import { useSessionStore } from "@/auth/sessionStore";
import { createEntityPromiseToast } from "@/lib/toast-utils.js";
import { checkOfflineReady, destination } from "../offline/continuity.js";
import { loadOnlineCheckout, onlineCheckoutScope, writeCheckout, type SavedCheckout } from "../offline/cartPersistence.js";
import { useOfflineStore, type OfflineSaleInput } from "../offline/offlineStore.js";
import { useCartStore } from "../stores/useCartStore.js";
import type { CreateSalePayload } from "../schemas/cart.schema.js";
import type { SaleReceiptData } from "../types/receipt.types.js";
import type { CartType } from "../types/cart.types.js";
import type { SalesStore } from "../types/sales.types.js";

export const session = () => ({
  scope: onlineCheckoutScope(useSessionStore.getState().activeLocationId),
  destination: destination(),
});

export async function preflightOffline(cart: CartType[]) {
  if (cart.some(item => item.trackingType === "batch" || item.trackingType === "serial" || item.batchScan)) {
    throw new Error("Reconnect to verify holds and recalls before selling tracked stock.");
  }
  if (cart.some(item => item.markdownId || item.priceOverride?.clearance)) {
    throw new Error("Clearance pricing requires online checkout.");
  }
  await checkOfflineReady(useOfflineStore.getState().connection);
  const { debitGrants, getGrants } = await import("../offline/allocations.js");
  const demand = offlineDemand(cart);
  const ids = [...new Set(demand.map(line => line.variantId))];
  const rows = await Promise.all(ids.map(id => getGrants(id)));
  debitGrants(rows.flat(), demand, Date.now(), useOfflineStore.getState().connection?.store);
}

type Services = CheckoutServices<CreateSalePayload, SaleReceiptData, OfflineSaleInput>;
export function browserCheckout(input: {
  cart: CartType[];
  errorMessage?: (error: unknown) => string | undefined;
  createSale: SalesStore["createSale"];
  current: () => boolean;
  status: (state: CheckoutStatus) => void;
  present: (receipt: SaleReceiptData) => void;
  drawer: (id: number) => void;
}) {
  const services: Services = {
    session,
    quote: { current: input.current },
    operations: {
      load: loadOnlineCheckout,
      save: record => writeCheckout(record, "save", input.cart),
      async finish(record, applied) {
        await writeCheckout(record, applied ? "applied" : "rejected");
        // Windows finish verifies that SQLite recorded a definitive rejection.
        // A timeout, a failed verification or a later sale must keep its key.
        if (applied || !window.ezposDesktop) return;
        const active = session();
        const state = useCartStore.getState();
        if (active.scope === record.scope && active.destination === record.destination &&
            state.checkoutIdempotencyKey === record.payload.idempotencyKey) {
          state.clearCheckoutIdempotency();
        }
      },
    },
    inventory: { reserveAndRecord: operation => useOfflineStore.getState().recordOfflineSale(operation) },
    transport: {
      errorStatus: error => isAxiosError(error) ? error.response?.status : undefined,
      async submit(payload) {
        const response = await createEntityPromiseToast({
          data: payload,
          apiCall: input.createSale,
          entityName: "Create Sale",
          ...(input.errorMessage && {errorMessage: input.errorMessage}),
          getSuccessMessage: result => result.data.sale.invoiceNumber + " " + result.message,
        });
        const { sale, receipt } = response.data;
        if (receipt && receipt.invoiceNumber !== sale.invoiceNumber) throw new Error("Verify the original invoice.");
        return { saleId: sale.id, invoiceNumber: sale.invoiceNumber, receipt };
      },
    },
    printing: { present: input.present },
    drawer: { open: input.drawer },
    status: input.status,
  };
  const workflow = createCheckout(services);
  // Rollback applies only to new direct sales. Both flows persist the same
  // record, so the versioned reader can finish either one after a restart.
  async function legacy(record: SavedCheckout) {
    await services.operations.save(record);
    if (record.scope !== session().scope || record.destination !== destination()) return;
    services.status("pending");
    let result;
    try {
      result = await services.transport.submit(record.payload);
    } catch (error) {
      if (rejectedCheckout(services.transport.errorStatus(error), false)) {
        await services.operations.finish(record, false);
      }
      throw error;
    }
    if (!Number.isSafeInteger(result.saleId) || result.saleId <= 0 || !result.invoiceNumber?.trim()) throw new Error("Missing sale confirmation.");
    await services.operations.finish(record, true);
    if (record.scope !== session().scope || record.destination !== destination()) return;
    services.status("applied");
    if (hasCashTender(record.payload)) input.drawer(result.saleId);
    if (result.receipt) input.present(result.receipt);
  }
  return { ...workflow, legacy };
}

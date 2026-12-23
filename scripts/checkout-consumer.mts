// Compile against the built package exports just as an installed client would.
// Keep this outside both workspaces so TypeScript cannot fall back to self imports.
import {
  saleRequestV1, saleInputV1, saleResponseV1, saleErrorV1,
  type SaleRequestV1, type SaleResponseV1, type SaleErrorV1,
} from "@ezpos/contracts";
import {
  InstalledSession, DeviceAccessDenied, type DeviceTransport, type DeviceVault,
  type DeviceSnapshot, offlineCash, getCartTotals, documentHtml,
  officeJournal, stockJournal, tradeJournal, registerJournal, usedBasket,
} from "@ezpos/pos-core";

export function checkout(input: unknown, reply: unknown) {
  const wire: SaleRequestV1 = saleRequestV1.parse(input);
  const date: Date = saleInputV1.parse(wire).saleDate;
  const result = saleResponseV1.safeParse(reply);
  const response: SaleResponseV1 | SaleErrorV1 = result.success
    ? result.data : saleErrorV1.parse(reply);
  return { date, response, key: wire.idempotencyKey };
}

export function register(vault: DeviceVault, transport: DeviceTransport, snapshot: DeviceSnapshot) {
  const session = new InstalledSession(vault, transport, Date.now);
  const scope: string = offlineCash.ticketScope(snapshot);
  return { session, scope, clock: offlineCash.trustedClock(), DeviceAccessDenied };
}

export type OfflineRecord = {
  basket: offlineCash.Basket;
  ticket: offlineCash.Ticket;
  slot: offlineCash.Slot;
  receipt: offlineCash.Posted;
};

export const operations = {
  officeJournal, stockJournal, tradeJournal, registerJournal, usedBasket,
  getCartTotals, documentHtml, allowances: offlineCash.allowances,
  reconcile: offlineCash.reconcile, priceLines: offlineCash.priceLines,
};

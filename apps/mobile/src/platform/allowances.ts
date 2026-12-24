import { offlineCash } from "@ezpos/pos-core";

export const { allowances, reconcile, ticketScope, trustedClock, priceLines } = offlineCash;
export type Basket = offlineCash.Basket;
export type Ticket = offlineCash.Ticket;
export type Slot = offlineCash.Slot;
export type Posted = offlineCash.Posted;

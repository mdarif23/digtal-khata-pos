import type { ShippedTransferLot } from "../../db/schema/stockTransfers.js";
import { ConflictError } from "../../utils/handleError.js";

const epsilon = 1e-8;

/** Match a partial receipt to the immutable shipping order and original lots. */
export function sliceTransferLots(lots: ShippedTransferLot[], alreadyReceived: number, quantity: number) {
  let offset = alreadyReceived;
  let remaining = quantity;
  const received: ShippedTransferLot[] = [];
  for (const lot of lots) {
    if (remaining <= epsilon) break;
    if (offset >= lot.quantity - epsilon) {
      offset = Math.max(0, offset - lot.quantity);
      continue;
    }
    const take = Math.min(lot.quantity - offset, remaining);
    const serials = lot.serials.slice(offset, offset + take);
    if (lot.serials.length > 0 && (lot.serials.length !== lot.quantity || serials.length !== take)) {
      throw new ConflictError("The shipped serials do not reconcile with the transfer lot.");
    }
    received.push({ ...lot, quantity: take, serials });
    remaining -= take;
    offset = 0;
  }
  if (remaining > epsilon) throw new ConflictError("The shipped lots do not cover the requested receipt.");
  return received;
}

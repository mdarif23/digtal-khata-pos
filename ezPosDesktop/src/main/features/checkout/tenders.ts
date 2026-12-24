import { z } from "zod";
import type { DeviceSnapshot } from "@ezpos/pos-core";
import { checkout, type Journal } from "../../journal";
import { denied } from "../../response";
import { journals } from "../history";

const id = z.number().int().positive().max(2147483647);

type Cashier = {
  accessMode: string;
  businesses: { permissions: readonly string[] }[];
};

// Pin the accepting shift before recording. A restart may only recover this
// shift's original operation, even when a new drawer has opened.
export async function freezePayment(
  db: Journal,
  register: { readonly scope: string; readonly delivery: boolean },
  snapshot: DeviceSnapshot,
  cashier: Cashier,
  record: unknown,
  cart: unknown[],
  currentShift: () => Promise<Response>,
) {
  const active = register.scope;
  const history = journals(db, active);
  history.ensureNoPendingTrade();
  if (history.operations.read().pending) throw Error("Check the outstanding register operation.");
  const order = checkout.parse(record);
  if (order.payload.delivery && !register.delivery) throw Error("Review delivery on a connected register.");
  const { userId, businessId, terminalId, locationId } = snapshot;
  if (cashier.accessMode !== "full" || !cashier.businesses[0].permissions.includes("pos.create_sale") ||
    order.scope !== `cart:${userId}:${businessId}:t${terminalId}:checkout:${locationId}`)
    throw Error("Verify the signed-in cashier and register.");

  const res = await currentShift();
  if (!res.ok) throw Error("Verify the current shift.");
  const shift = (await res.json()).data;
  if (active !== register.scope || shift?.status !== "open" || shift.locationId !== locationId ||
    shift.terminalId !== terminalId) throw Error("Open the register on this counter.");
  db.freeze(active, order, cart, [], id.parse(shift.id));
}

export function claimDrawer(db: Journal, scope: string, terminal: number, body: unknown) {
  const command = z.object({
    terminalId: z.literal(terminal),
    type: z.literal("drawer_open"),
    requestId: z.string().uuid(),
    saleId: id,
  }).strict().parse(body);
  db.claimDrawer(scope, command.saleId, command.requestId);
}

export const definiteRejection = (status: number) => [400, 403, 404, 409, 422].includes(status);

export function settleSale(
  db: Journal,
  scope: string,
  frozen: ReturnType<Journal["sending"]>,
  status: number,
  data: unknown,
) {
  const key = frozen.payload.idempotencyKey;
  if (status === 201) db.confirm(scope, key, data);
  else if (frozen.first && definiteRejection(status)) db.reject(scope, key);
  else if (status !== 401) return denied("Check the original receipt before trying again.", 503);
}

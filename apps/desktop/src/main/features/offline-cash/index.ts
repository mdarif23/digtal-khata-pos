import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DeviceAccessDenied, offlineCash as cash } from "@ezpos/pos-core";
import type { Journal } from "../../journal";
import type { RegisterSession } from "../device";
import { journals } from "../history";

const id = z.number().int().positive().max(2147483647);
const offlineCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({
    action: z.literal("reserve"), items: z.array(z.object({
      variantId: id, quantity: z.number().int().min(1).max(99999),
    }).strict()).min(1).max(50)
  }).strict(),
  z.object({ action: z.literal("sell"), key: z.string().uuid(), cash: z.number().int().positive().max(9999999999) }).strict(),
  z.object({ action: z.literal("return"), key: z.string().uuid() }).strict(),
  z.object({ action: z.literal("sync") }).strict(),
]);
class OfflineRejection extends Error { }

// Reading an allowance is allowed during checkout. A write starts only after
// the register has taken its shared payment lock.
export function offlineOperation(db: Journal, session: RegisterSession, raw: unknown) {
  const command = offlineCommand.parse(raw);
  const scope = session.scope;
  const snapshot = session.snapshot;
  const identity = cash.ticketScope(snapshot);
  const ledger = cash.allowances(db.offlineStorage(), scope, identity);
  if (command.action === "list") return { items: ledger.list() };

  async function call<T>(path: string, body: unknown): Promise<T> {
    if (path !== "reserve" && path !== "recover" && path !== "upload" && path !== "resolve")
      throw Error("Unknown offline cash operation.");
    const response = await session.sendForCheckout(`/auth/device/windows/${path}`, body, path === "reserve");
    if (!response.ok) {
      if ([400, 403, 409, 422].includes(response.status)) throw new OfflineRejection();
      throw Error("Reconnect and sync.");
    }
    return (await response.json()).data;
  }

  async function run() {
    if (command.action === "reserve" || command.action === "sell") {
      const history = journals(db, scope);
      history.ensureNoPendingTrade();
      if (db.pending(scope) || history.operations.read().pending)
        throw Error("Check the pending checkout.");
    }

    if (command.action === "reserve") {
      if (!session.identity?.offlineCash) throw Error("New reservations paused.");
      const response = await session.sendForCheckout("/sessions/current", undefined, true);
      if (!response.ok) throw Error("Check the shift.");
      const shift = (await response.json()).data;
      if (shift?.status !== "open" || shift.terminalId !== snapshot.terminalId || shift.locationId !== snapshot.locationId)
        throw Error("Open this register.");
      const request: cash.Basket = {
        pricingVersion: 2, key: randomUUID(), shiftId: id.parse(shift.id), items: command.items,
      };
      ledger.begin(request);
      const start = performance.now();
      try {
        const ticket = await call<cash.Ticket>("reserve", request);
        if (ticket.key !== request.key) throw Error("Check the original reservation.");
        ledger.accept(ticket);
        session.clock.anchor(start, ticket.verified, session.snapshot.expiresAt);
      } catch (error) {
        if (error instanceof OfflineRejection) ledger.rejectRequest(request.key);
        throw error;
      }
    } else if (command.action === "sell") {
      const access = await session.offline(snapshot);
      if (!["pos.create_sale", "cash_register.view", "products.view"].every(p => access.permissions.includes(p)))
        throw new DeviceAccessDenied();
      ledger.sell(command.key, command.cash, session.clock.now);
    } else if (command.action === "return") {
      ledger.surrender(command.key);
    } else {
      await cash.reconcile(ledger, async request => {
        const result = await call<cash.Ticket | { key: string; scope: string; state: "cancelled" }>("recover", request);
        if (result.scope !== identity || result.key !== request.key) throw Error("Reservation changed.");
        if ("state" in result) {
          if (result.state !== "cancelled") throw Error("Verify reservation.");
          ledger.rejectRequest(request.key);
        } else ledger.accept(result);
      }, call, error => error instanceof OfflineRejection);
    }
    return ledger.list();
  }
  return { run };
}

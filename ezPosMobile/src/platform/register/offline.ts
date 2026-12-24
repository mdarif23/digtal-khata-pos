import { verifiedCash } from "./verifiedCash";
import * as Crypto from "expo-crypto";
import { DeviceAccessDenied, type DeviceSnapshot } from "@ezpos/pos-core";
import { reconcile, ticketScope, type allowances, type Ticket, type Basket } from "../allowances";
import type { journal, Row } from "../cash";
import type { syncThrottle } from "../syncThrottle";
import { active, session } from "../session/device";
import { clock, Rejected } from "../session/transport";
import type { RegisterCall } from "./lookup";

type OfflineContext = {
  s: DeviceSnapshot;
  scope: string;
  call: RegisterCall;
  local: Pick<ReturnType<typeof journal>, "state">;
  clear: () => void;
  ledger: ReturnType<typeof allowances>;
  attemptSync: ReturnType<typeof syncThrottle>;
};

export function registerOffline({ s, scope, call, local, clear, ledger, attemptSync }: OfflineContext) {
  async function prepare(order: Basket, first: boolean) {
    const before = performance.now();
    try {
      const ticket = await call<
        Ticket | { key: string; state: "cancelled"; scope: string }
      >(first ? "reserve" : "recover", order);
      if (ticket.key !== order.key || ticket.scope !== ticketScope(s))
        throw Error("Check the original reservation.");
      if ("state" in ticket) {
        if (first || ticket.state !== "cancelled")
          throw Error("Check the original reservation.");
        ledger.rejectRequest(order.key);
        throw new Rejected(
          "Basket was never reserved. Create a new basket.",
          false,
        );
      }
      ledger.accept(ticket);
      if (active.scope === scope && active.shift === order.shiftId)
        clock.anchor(before, ticket.verified, s.expiresAt);
    } catch (error) {
      if (
        first &&
        (error instanceof Rejected || error instanceof DeviceAccessDenied)
      )
        ledger.rejectRequest(order.key);
      throw error;
    }
  }
  const sendQueue = () =>
    reconcile(
      ledger,
      (order) => prepare(order, false),
      call,
      (error) => error instanceof Rejected,
    );
  let sending: Promise<void> | undefined;

  return {
    slots: ledger.list,
    reserve: async (shiftId: number, rows: Row[]) => {
      clear();
      if (local.state() || rows.some((r) => r.unit.id !== null || r.batchId || r.serialNumbers || r.discount || r.soldByWeight || r.priceOverride || !Number.isInteger(r.quantity)))
        throw Error("Only whole base units qualify.");
      const order: Basket = {
        pricingVersion: 2,
        key: Crypto.randomUUID(),
        shiftId,
        items: rows.map((r) => ({
          variantId: r.variantId,
          quantity: r.quantity,
        })),
      };
      await attemptSync(async () => {
        ledger.begin(order);
        await prepare(order, true);
      });
    },
    sync: () =>
      (sending ??= attemptSync(sendQueue).finally(() => {
        sending = undefined;
      })),
    surrender: ledger.surrender,
    available: (ticket: Ticket) => {
      if (active.scope !== scope || active.shift !== ticket.shiftId)
        return false;
      try {
        const now = clock.now();
        return now >= ticket.issued && now < ticket.expires;
      } catch {
        return false;
      }
    },
    offlineCash: async (key: string, cash: number) => {
      clear();
      return verifiedCash({
        scope, active, local, ledger, key, cash, now: clock.now,
        verify: async () => {
          const access = await session.offline(s);
          if (
            !access.permissions.includes("pos.create_sale") ||
            !access.permissions.includes("products.view")
          )
            throw new DeviceAccessDenied("Verify cashier permissions.");
        },
      });
    },
  };
}

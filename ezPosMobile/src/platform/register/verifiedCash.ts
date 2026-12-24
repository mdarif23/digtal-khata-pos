import type { allowances } from "../allowances";
import type { journal } from "../cash";

type CashCheck = {
  scope: string;
  active: Readonly<{scope: string; shift: number}>;
  local: Pick<ReturnType<typeof journal>, "state">;
  ledger: Pick<ReturnType<typeof allowances>, "list" | "sell">;
  key: string;
  cash: number;
  verify: () => Promise<void>;
  now: () => number;
};

export async function verifiedCash({ scope, active, local, ledger, key, cash, verify, now }: CashCheck) {
  const reconnect = "Reconnect to verify the original register and shift.";
  function currentShift() {
    const ticket = ledger.list().find((r) => r.key === key)?.ticket;
    if (local.state() || !ticket || active.scope !== scope || active.shift !== ticket.shiftId)
      throw Error(reconnect);
    return ticket.shiftId;
  }

  const originalShift = currentShift();
  await verify();
  // Reading SecureStore yields to the app. Keep the final check and the
  // ledger's atomic ticket validation and debit in one synchronous turn.
  if (currentShift() !== originalShift) throw Error(reconnect);
  ledger.sell(key, cash, now);
}

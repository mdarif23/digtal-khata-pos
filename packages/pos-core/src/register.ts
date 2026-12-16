export type InvoiceDue = {
  saleId: number;
  invoice: string;
  customerId: number;
  name: string;
  suffix: string | null;
  balance: number;
};
export type RegisterWrite =
  | { action: "open"; drawer: number; amount: number }
  | { action: "close"; shiftId: number; amount: number }
  | {
      action: "cash_in" | "cash_out";
      shiftId: number;
      amount: number;
      note: string;
    }
  | { action: "customer"; shiftId: number; name: string; phone: string }
  | {
      action: "collect";
      shiftId: number;
      saleId: number;
      customerId: number;
      balance: number;
      amount: number;
    };
export type RegisterStatus = {
  shift: {
    id: number;
    expectedCash: number | null;
    registerName: string;
  } | null;
  drawers: { id: number; name: string }[];
  rights: {
    open: boolean;
    close: boolean;
    cash: boolean;
    customer: boolean;
    collect: boolean;
  };
  approval: boolean;
};
export type RegisterPending = {
  key: string;
  action: RegisterWrite["action"];
  shiftId: number | null;
  amount?: number;
  balance?: number;
};
export type RegisterReceipt = {
  key: string;
  action: RegisterWrite["action"] | "cancelled";
  shiftId: number | null;
  amount?: number;
  customerId?: number;
  invoice?: string;
  paymentId?: number;
  remaining?: number;
  expected?: number;
  difference?: number;
};
export type RegisterHistory = {
  pending?: RegisterPending;
  last?: RegisterReceipt;
};
const invalid = () =>
  Error("Check the original register operation before continuing.");
const cents = (amount: number) => Math.round(amount * 100);
const money = (v: unknown): v is number =>
  typeof v === "number" &&
  Number.isFinite(v) &&
  Math.abs(v * 100 - cents(v)) < 0.00001;
const positiveId = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

// Keep contact data and movement notes out of the local recovery record.
// Resolve a missing response on the issuing API before allowing another write.
export function registerJournal(
  read: () => RegisterHistory,
  save: (state: RegisterHistory) => void,
) {
  function start(cmd: RegisterWrite & { key: string }) {
    const old = read();
    if (
      old.pending ||
      !cmd.key ||
      !(
        [
          "open",
          "close",
          "cash_in",
          "cash_out",
          "customer",
          "collect",
        ] as string[]
      ).includes(cmd.action)
    )
      throw invalid();
    const pending: RegisterPending = {
      action: cmd.action,
      key: cmd.key,
      shiftId: cmd.action === "open" ? null : cmd.shiftId,
    };
    if (cmd.action !== "open" && !positiveId(cmd.shiftId)) throw invalid();
    if (cmd.action !== "customer") {
      if (
        !money(cmd.amount) ||
        cmd.amount < 0 ||
        (!cmd.amount && cmd.action !== "open" && cmd.action !== "close")
      )
        throw invalid();
      pending.amount = cmd.amount;
    }
    if (cmd.action === "collect") {
      if (!money(cmd.balance) || cmd.amount > cmd.balance) throw invalid();
      pending.balance = cmd.balance;
    }
    save({ ...old, pending });
  }
  function resolve(reply: RegisterReceipt, recovery: boolean) {
    const p = read().pending;
    if (!p || !reply || reply.key !== p.key) throw invalid();
    if (reply.action === "cancelled") {
      if (!recovery || reply.shiftId !== null) throw invalid();
    } else {
      if (
        reply.action !== p.action ||
        !positiveId(reply.shiftId) ||
        (p.shiftId !== null && reply.shiftId !== p.shiftId) ||
        reply.amount !== p.amount
      )
        throw invalid();
      if (
        reply.action === "collect" &&
        (!positiveId(reply.paymentId) ||
          !reply.invoice ||
          !money(reply.remaining) ||
          cents(reply.remaining) !== cents(p.balance!) - cents(p.amount!))
      )
        throw invalid();
      if (reply.action === "customer" && !positiveId(reply.customerId))
        throw invalid();
      if (
        reply.action === "close" &&
        (!money(reply.difference) ||
          !money(reply.expected) ||
          cents(reply.difference) !== cents(p.amount!) - cents(reply.expected))
      )
        throw invalid();
    }
    save({ last: reply });
  }
  function reject(key: string) {
    const { pending, last } = read();
    if (!pending || pending.key !== key) throw invalid();
    save(last ? { last } : {});
  }
  return { read, start, resolve, reject };
}

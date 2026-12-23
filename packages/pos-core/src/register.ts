export type InvoiceDue = {
  saleId: number;
  invoice: string;
  customerId: number;
  name: string;
  suffix: string | null;
  balance: number;
};
type Allocation = { saleId: number; balance: number; amount: number };
type Collection = {
  action: "collect";
  shiftId: number;
  customerId: number;
} & (Allocation | { amount: number; allocations: Allocation[] });

export type CashCount = { value: number; count: number };

export type RegisterWrite =
  | { action: "open"; drawer: number; amount: number; denominations?: CashCount[] }
  | {
      action: "close";
      shiftId: number;
      amount: number;
      denominations?: CashCount[];
      notes?: string;
      closeWindow?: string;
    }
  | {
      action: "cash_in" | "cash_out";
      shiftId: number;
      amount: number;
      note: string;
    }
  | { action: "customer"; shiftId: number; name: string; phone: string }
  | Collection;
export type RegisterStatus = {
  denominationCounts?: boolean;
  denominationValues?: number[];
  blockers?: { offline: number; payments: number };
  shift: {
    id: number;
    expectedCash: number | null;
    blindCount?: boolean;
    closeWindow?: string;
    registerName: string;
  } | null;
  drawers: { id: number; name: string }[];
  rights: {
    open: boolean;
    close: boolean;
    cash: boolean;
    customer: boolean;
    collect: boolean;
    collectBatch?: boolean;
  };
  approval: boolean;
};
export type RegisterPending = {
  key: string;
  action: RegisterWrite["action"];
  shiftId: number | null;
  amount?: number;
  balance?: number;
  allocations?: Allocation[];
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
  allocations?: {
    saleId: number;
    invoice: string;
    paymentId: number;
    amount: number;
    remaining: number;
  }[];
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

// Work in poisha. A zero count is valid, an absent or invalid sheet is not.
export function countCash(rows: readonly CashCount[]): number | undefined {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 30) return;
  const seen = new Set<number>();
  let total = 0;
  for (const row of rows) {
    if (!row || !money(row.value) || row.value <= 0 || row.value > 99_999_999.99 ||
        !Number.isSafeInteger(row.count) || row.count < 0 || row.count > 99_999_999)
      return;
    const unit = cents(row.value);
    if (unit < 1 || seen.has(unit)) return;
    seen.add(unit);
    total += unit * row.count;
    if (!Number.isSafeInteger(total) || total > 9_999_999_999) return;
  }
  return total / 100;
}

// This indicator applies to a successful stock read. Offline grant expiry,
// checkout pricing and stock reservations remain server decisions.
export function stockAge(
  lastRefresh: number | null | undefined,
  now = Date.now(),
): "unknown" | "stale" | "fresh" {
  if (typeof lastRefresh !== "number" || !Number.isSafeInteger(lastRefresh) ||
      lastRefresh <= 0 || !Number.isSafeInteger(now) || lastRefresh > now) return "unknown";
  return now - lastRefresh < 5 * 60_000 ? "fresh" : "stale";
}

function validAllocations(lines: Allocation[], total: number) {
  return (
    Array.isArray(lines) &&
    lines.length >= 2 &&
    lines.length <= 25 &&
    money(total) &&
    total > 0 &&
    total <= 10_000_000 &&
    lines.every(
      (line, index) =>
        positiveId(line?.saleId) &&
        money(line.balance) &&
        line.balance <= 99_999_999.99 &&
        money(line.amount) &&
        line.amount > 0 &&
        (index === lines.length - 1
          ? line.amount <= line.balance
          : line.amount === line.balance),
    ) &&
    new Set(lines.map((line) => line.saleId)).size === lines.length &&
    lines.reduce((sum, line) => sum + cents(line.amount), 0) === cents(total)
  );
}

// The cashier chooses the allocation order. Every selected invoice must
// receive cash. Only the final one can be partially covered by this preview.
export function planCollection(
  shiftId: number,
  invoices: InvoiceDue[],
  amount: number,
): Collection | undefined {
  const first = invoices[0];
  if (
    !first ||
    !positiveId(shiftId) ||
    !positiveId(first.customerId) ||
    invoices.some((line) => line.customerId !== first.customerId) ||
    !money(amount) ||
    amount <= 0 ||
    amount > 10_000_000
  )
    return;
  const customerId = first.customerId;
  if (invoices.length === 1) {
    const { saleId, balance } = first;
    if (!positiveId(saleId) || !money(balance) || amount > balance) return;
    return { action: "collect", shiftId, customerId, saleId, balance, amount };
  }
  let left = cents(amount);
  const allocations = invoices.map(({ saleId, balance }) => {
    const paid = Math.min(left, cents(balance));
    left -= paid;
    return { saleId, balance, amount: paid / 100 };
  });
  if (!left && validAllocations(allocations, amount))
    return { action: "collect", shiftId, customerId, amount, allocations };
}

function checkAllocationReceipt(
  pending: RegisterPending,
  reply: RegisterReceipt,
) {
  const lines = pending.allocations!;
  const paid = reply.allocations;
  if (
    !validAllocations(lines, pending.amount!) ||
    reply.paymentId !== undefined ||
    reply.invoice !== undefined ||
    reply.remaining !== undefined ||
    !Array.isArray(paid) ||
    paid.length !== lines.length ||
    lines.some((line, index) => {
      const leg = paid[index];
      return (
        !leg ||
        leg.saleId !== line.saleId ||
        leg.amount !== line.amount ||
        !positiveId(leg.paymentId) ||
        typeof leg.invoice !== "string" ||
        !leg.invoice.trim() ||
        !money(leg.remaining) ||
        cents(leg.remaining) !== cents(line.balance) - cents(line.amount)
      );
    }) ||
    new Set(paid.map((leg) => leg.paymentId)).size !== lines.length
  )
    throw invalid();
}

// Keep contact data and movement notes out of the local recovery record.
// Resolve a missing response on the issuing API before allowing another write.
export function registerJournal(
  load: () => RegisterHistory,
  save: (state: RegisterHistory) => void,
) {
  function read() {
    const history = load();
    // A damaged pending record must never look like an empty register.
    if (!history || typeof history !== "object" || Array.isArray(history)) throw invalid();
    const p = history.pending;
    if (p !== undefined) {
      if (!p || typeof p.key !== "string" || !p.key.trim() ||
          !["open", "close", "cash_in", "cash_out", "customer", "collect"].includes(p.action) ||
          (p.action === "open" ? p.shiftId !== null : !positiveId(p.shiftId)) ||
          (p.action !== "customer" && (!money(p.amount) || p.amount < 0)))
        throw invalid();
    }
    return history;
  }
  function start(cmd: RegisterWrite & { key: string }) {
    const old = read();
    if (
      old.pending ||
      typeof cmd.key !== "string" || !cmd.key.trim() ||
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
    if (cmd.action === "open" || cmd.action === "close") {
      if (cmd.amount > 99_999_999.99 ||
          (cmd.denominations !== undefined && countCash(cmd.denominations) !== cmd.amount))
        throw invalid();
      if (cmd.action === "close" && cmd.notes !== undefined &&
          (typeof cmd.notes !== "string" || !cmd.notes.trim() || cmd.notes.trim().length > 500))
        throw invalid();
    }
    if (cmd.action === "collect") {
      if (!positiveId(cmd.customerId) || cmd.amount > 10_000_000)
        throw invalid();
      if ("allocations" in cmd) {
        if (
          "saleId" in cmd ||
          "balance" in cmd ||
          !validAllocations(cmd.allocations, cmd.amount)
        )
          throw invalid();
        pending.allocations = cmd.allocations.map(
          ({ saleId, balance, amount }) => ({ saleId, balance, amount }),
        );
      } else {
        if (
          !positiveId(cmd.saleId) ||
          !money(cmd.balance) ||
          cmd.amount > cmd.balance
        )
          throw invalid();
        pending.balance = cmd.balance;
      }
    }
    save({ ...old, pending });
  }
  function resolve(reply: RegisterReceipt, recovery: boolean) {
    const p = read().pending;
    if (!p || !reply || reply.key !== p.key) throw invalid();
    if (reply.action === "cancelled") {
      if (
        !recovery ||
        reply.shiftId !== null ||
        reply.amount !== undefined ||
        reply.allocations !== undefined ||
        reply.paymentId !== undefined ||
        reply.expected !== undefined || reply.difference !== undefined ||
        reply.remaining !== undefined || reply.invoice !== undefined ||
        reply.customerId !== undefined
      )
        throw invalid();
    } else {
      if (
        reply.action !== p.action ||
        !positiveId(reply.shiftId) ||
        (p.shiftId !== null && reply.shiftId !== p.shiftId) ||
        reply.amount !== p.amount
      )
        throw invalid();
      if (p.allocations) {
        if (reply.action !== "collect") throw invalid();
        checkAllocationReceipt(p, reply);
      } else if (
        reply.allocations !== undefined ||
        (reply.action === "collect" &&
          (!positiveId(reply.paymentId) ||
            !reply.invoice ||
            !money(reply.remaining) ||
            cents(reply.remaining) !== cents(p.balance!) - cents(p.amount!)))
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
    // Do not persist echoed denomination sheets or notes on either success path.
    if (reply.action === "open" || reply.action === "close") {
      const { key, shiftId, action, amount, expected, difference } = reply;
      save({ last: { key, shiftId, action, amount: amount!,
        ...(action === "close" ? { expected: expected!, difference: difference! } : {}),
      } });
    } else if (reply.action === "cancelled") {
      save({ last: { key: reply.key, shiftId: null, action: "cancelled" } });
    } else {
      save({ last: reply });
    }
  }
  function reject(key: string) {
    const { pending, last } = read();
    if (!pending || pending.key !== key) throw invalid();
    save(last ? { last } : {});
  }
  return { read, start, resolve, reject };
}

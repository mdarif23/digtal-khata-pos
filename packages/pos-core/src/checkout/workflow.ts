export type CheckoutMode = "legacy" | "compare" | "shared";
export type CheckoutStatus = "pending" | "unknown" | "applied" | "applied-review" | "rejected";
export type CheckoutRequest = { idempotencyKey?: string | undefined; payments: readonly { method: string; amount?: number | undefined }[] };

/** Only a positive applied cash leg can trigger a drawer, even in a split. */
export function hasCashTender(payload: CheckoutRequest) {
  return payload.payments.some(({ method, amount }) =>
    method === "cash" && typeof amount === "number" && Number.isFinite(amount) && amount > 0,
  );
}
export type CheckoutRecord<P> = {
  scope: string;
  destination: string;
  version: 1;
  kind: "sale" | "card";
  payload: P;
};

export function confirmationState(entry: {
  status: "pending" | "synced" | "failed"; conflictId?: number; attempts: number;
}): CheckoutStatus {
  if (entry.status === "failed") return "rejected";
  if (entry.status === "synced") return entry.conflictId != null ? "applied-review" : "applied";
  return entry.attempts ? "unknown" : "pending";
}

export function rejectedCheckout(code: number | undefined, recovery: boolean) {
  if (recovery) return code === 400 || code === 422;
  return code !== undefined && code >= 400 && code < 500 && ![401, 408, 425, 429].includes(code);
}

export interface CheckoutServices<P extends CheckoutRequest, R, O> {
  session: () => { scope: string; destination: string };
  quote: { current: () => boolean };
  operations: {
    save(record: CheckoutRecord<P>): Promise<void>;
    load(scope: string): Promise<CheckoutRecord<P> | null>;
    finish(record: CheckoutRecord<P>, applied: boolean): Promise<void>;
  };
  // Implementations must debit grants and persist the operation atomically.
  inventory: { reserveAndRecord(input: O): Promise<string> };
  transport: {
    submit(payload: P): Promise<{ saleId: number; invoiceNumber: string; receipt?: R | undefined }>;
    errorStatus(error: unknown): number | undefined;
  };
  printing: { present(receipt: R): void };
  drawer: { open(saleId: number): void };
  status(state: CheckoutStatus): void;
}

export function createCheckout<P extends CheckoutRequest, R, O>(ports: CheckoutServices<P, R, O>) {
  const matches = (record: CheckoutRecord<P>) => {
    const session = ports.session();
    return record.version === 1 && record.scope === session.scope && record.destination === session.destination;
  };
  async function submit(record: CheckoutRecord<P>, recovery = false) {
    if (!matches(record) || record.kind !== "sale" || !record.payload.idempotencyKey) {
      throw new Error("Check the original sale and register.");
    }
    if (recovery) {
      // Never reprice, switch destination or generate a key on recovery.
      const original = await ports.operations.load(record.scope);
      if (!original || !matches(original) || original.kind !== "sale" ||
          original.payload.idempotencyKey !== record.payload.idempotencyKey) {
        throw new Error("Reopen checkout to check the saved operation.");
      }
      record = original;
    } else {
      if (!ports.quote.current()) throw new Error("Review the updated quote before accepting payment.");
      await ports.operations.save(record);
    }
    if (!matches(record)) throw new Error("Reopen the original register.");
    ports.status("pending");
    let reply;
    try {
      reply = await ports.transport.submit(record.payload);
      if (!Number.isSafeInteger(reply.saleId) || reply.saleId <= 0 || !reply.invoiceNumber?.trim()) {
        throw new Error("Missing sale confirmation.");
      }
    } catch (error) {
      const rejected = rejectedCheckout(ports.transport.errorStatus(error), recovery);
      if (rejected) await ports.operations.finish(record, false);
      if (matches(record)) ports.status(rejected ? "rejected" : "unknown");
      throw error;
    }
    await ports.operations.finish(record, true);
    if (!matches(record)) return;
    ports.status("applied");
    if (!recovery && hasCashTender(record.payload)) ports.drawer.open(reply.saleId);
    if (reply.receipt) ports.printing.present(reply.receipt);
  }

  async function offline(input: O) {
    const owner = ports.session();
    const id = await ports.inventory.reserveAndRecord(input);
    const active = ports.session();
    if (active.scope !== owner.scope || active.destination !== owner.destination) return;
    ports.status("pending");
    return id;
  }

  return { submit, offline };
}

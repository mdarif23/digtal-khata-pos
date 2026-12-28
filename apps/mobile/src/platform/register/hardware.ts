import type { RegisterCall } from "./lookup";
import type { Receipt, Variant } from "../cash";

type Job =
  | { action: "drawer"; key: string }
  | { action: "receipt"; key: string; requestId: string; copy: boolean }
  | { action: "label"; variantId: number; barcode: string; requestId: string };
type Reply = { id: number; terminalId: number; type: string; status: string; queue?: string };
export type Outcome = "accepted" | "blocked" | "uncertain" | "paper_out" | "offline" | "jammed" | "label_offline" | "label_check";
const routes = { drawer: "drawer_open", receipt: "print_receipt", label: "print_label" };

// The same cashier can return to the same register while an old token
// refresh is still in flight. A matching account alone cannot authorize it.
let session = Symbol();
export function endHardwareSession() {
  session = Symbol();
}
export function hardwareSession() {
  const original = session;
  return () => original === session;
}

export function registerHardware(
  call: RegisterCall, terminalId: number, uuid: () => string,
  current: () => boolean, saved: () => Receipt[],
  pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  rejected = (_error: unknown) => false,
) {
  // Submit once. A timeout or a lost response can mean that output already
  // happened. Only status reads may repeat, and only for this exact command.
  async function send(job: Job): Promise<Outcome> {
    let submitted = false;
    try {
      if (!current()) return "blocked";
      let row = await call<Reply>("hardware", job);
      submitted = true;
      const id = row.id;
      for (let attempt = 0; ; attempt++) {
        if (!Number.isSafeInteger(id) || id < 1 || row.id !== id ||
            row.terminalId !== terminalId || row.type !== routes[job.action]) return "uncertain";
        if (row.status === "completed") return "accepted";
        if (row.status === "failed" || row.status === "expired") {
          if (job.action === "label" && row.status === "failed") {
            if (row.queue === "offline") return "label_offline";
            if (["unknown", "unavailable", "attention", "missing"].includes(row.queue ?? "")) return "label_check";
          }
          if (row.queue === "paper_out" || row.queue === "offline" || row.queue === "jammed") return row.queue;
          return "blocked";
        }
        if (attempt >= 11 || !["pending","received","validated","executing"].includes(row.status)) return "uncertain";
        await pause(attempt < 2 ? 600 : 1800);
        if (!current()) return "uncertain";
        row = await call<Reply>("hardware", { action: "status", id });
      }
    } catch (error) {
      return !submitted && rejected(error) ? "blocked" : "uncertain";
    }
  }
  return {
    async drawer(receipt: Receipt): Promise<Outcome> {
      // Only a first, confirmed, positive cash payment can reach this method.
      // Recovery and printing never call it. Failure cannot reject a paid sale.
      try {
        const last = saved()[0];
        if (!last || last.key !== receipt.key || last.invoice !== receipt.invoice ||
            last.total !== receipt.total || !(last.total > 0) || !(last.cash >= last.total)) return "blocked";
        return await send({ action: "drawer", key: last.key });
      } catch { return "blocked"; }
    },
    async receipt(receipt: Receipt, copy: boolean): Promise<Outcome> {
      if (!saved().some(r => r.key === receipt.key && r.invoice === receipt.invoice && r.total === receipt.total))
        return "blocked";
      return send({ action: "receipt", key: receipt.key, copy, requestId: uuid() });
    },
    async label(product: Variant): Promise<Outcome> {
      if (!product.barcode || product.scan?.unitId || product.scan?.weighted) return "blocked";
      return send({ action: "label", variantId: product.id, barcode: product.barcode, requestId: uuid() });
    },
  };
}

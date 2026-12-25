import { create } from "zustand";
import axios from "../../../api/axios.js";

/**
 * Real-time register updates (Module 11) over Server-Sent Events.
 *
 * The client keeps ONE stream per register page. Events are convenience
 * signals only: they bump revision counters and the affected stores refresh
 * through their normal APIs (which re-validate everything server-side).
 * Real-time never replaces server-side validation.
 *
 * Reconnect strategy: EventSource reconnects on its own for transient
 * network errors, but our ticket is ONE-TIME — so on error we close the
 * stream and re-ticket with a small backoff.
 */

export type RealtimeEvent =
  | { kind: "sale.created"; locationId: number; saleId: number }
  | { kind: "held_sales.changed"; locationId: number }
  | { kind: "register.changed"; locationId: number }
  | { kind: "notification.created" }
  /** Catalog edits (multi-terminal): business-wide product cache refresh. */
  | { kind: "product.changed"; locationId: number | null }
  /** Customer create (multi-terminal): refresh open customer pickers. */
  | { kind: "customer.changed"; locationId: number | null }
  /** Terminal registry changes (multi-terminal): refresh binding UIs. */
  | { kind: "terminal.changed"; locationId: number };

interface RealtimeState {
  connected: boolean;
  /** Bumped on each event — consumers watch these to refetch. */
  stockRevision: number;
  holdsRevision: number;
  registerRevision: number;
  notificationRevision: number;
  productRevision: number;
  customerRevision: number;
  terminalRevision: number;
  start: () => void;
  stop: () => void;
}

// Own the whole ticket -> stream -> retry lifetime. Cleanup can run before
// the first ticket arrives (including StrictMode's development remount).
let lifetime: AbortController | null = null;

export const useRealtimeStore = create<RealtimeState>()((set) => ({
  connected: false,
  stockRevision: 0,
  holdsRevision: 0,
  registerRevision: 0,
  notificationRevision: 0,
  productRevision: 0,
  customerRevision: 0,
  terminalRevision: 0,

  start: () => {
    if (lifetime) return;
    lifetime = new AbortController();
    void connect(set, lifetime.signal, 2_000);
  },

  stop: () => {
    lifetime?.abort();
    lifetime = null;
    set({ connected: false });
  },
}));

async function connect(
  set: typeof useRealtimeStore.setState,
  signal: AbortSignal,
  backoffMs: number,
): Promise<void> {
  if (signal.aborted) return;
  const retry = () => {
    if (signal.aborted) return;
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      void connect(set, signal, Math.min(backoffMs * 2, 60_000));
    }, backoffMs);
    const cancel = () => clearTimeout(timer);
    signal.addEventListener("abort", cancel, { once: true });
  };
  try {
    const res = await axios.post<{ data: { ticket: string } }>(
      "/realtime/ticket", null, { signal, timeout: 10_000 },
    );
    if (signal.aborted) return;
    const ticket = res.data.data.ticket;
    const source = new EventSource(
      `${axios.defaults.baseURL ?? ""}/realtime/stream?ticket=${encodeURIComponent(ticket)}`,
    );
    const close = () => {
      source.onopen = source.onmessage = source.onerror = null;
      source.close();
    };
    signal.addEventListener("abort", close, { once: true });
    source.onopen = () => {
      backoffMs = 2_000;
      set({ connected: true });
    };
    source.onmessage = (message) => {
      try {
        const event = JSON.parse(message.data) as RealtimeEvent;
        switch (event.kind) {
          case "sale.created":
            set((state) => ({ stockRevision: state.stockRevision + 1 }));
            break;
          case "held_sales.changed":
            set((state) => ({ holdsRevision: state.holdsRevision + 1 }));
            break;
          case "register.changed":
            set((state) => ({ registerRevision: state.registerRevision + 1 }));
            break;
          case "notification.created":
            set((state) => ({
              notificationRevision: state.notificationRevision + 1,
            }));
            break;
          case "product.changed":
            set((state) => ({ productRevision: state.productRevision + 1 }));
            break;
          case "customer.changed":
            set((state) => ({ customerRevision: state.customerRevision + 1 }));
            break;
          case "terminal.changed":
            set((state) => ({ terminalRevision: state.terminalRevision + 1 }));
            break;
        }
      } catch {
        // Malformed event — ignore.
      }
    };
    source.onerror = () => {
      signal.removeEventListener("abort", close);
      close();
      set({ connected: false });
      retry();
    };
  } catch {
    retry();
  }
}

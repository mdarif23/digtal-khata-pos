import { currentDrawerBinding } from "../auth/terminalBinding";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { DeviceMode, DeviceResult, ReceiptPrintPayload } from "./types.js";
import {
  connectUsbPrinter,
  disconnectUsbPrinter,
  isUsbSupported,
  kickDrawerUsb,
  printReceiptUsb,
  usbPrinterConnected,
} from "./usb.js";

/**
 * Device manager (Module 9): tracks the configured mode and connection
 * status; every action RESOLVES a DeviceResult — hardware failures are
 * statuses, never exceptions into the sale flow. The browser-print path is
 * the permanent fallback and always reports ok (it defers to the existing
 * iframe print pipeline).
 */

interface HardwareState {
  mode: DeviceMode;
  drawerConsent: { binding: NonNullable<ReturnType<typeof currentDrawerBinding>> } | null;
  usbSupported: boolean;
  connected: boolean;
  lastError: string | null;
  setMode: (mode: DeviceMode) => void;
  setAutoDrawerKick: (value: boolean) => void;
  connect: () => Promise<DeviceResult>;
  disconnect: () => void;
  refresh: () => void;
  printReceipt: (
    payload: ReceiptPrintPayload,
    browserFallback: () => Promise<boolean>,
  ) => Promise<DeviceResult>;
  kickDrawer: (browserFallback?: () => Promise<boolean>) => Promise<DeviceResult>;
}

export const useHardwareStore = create<HardwareState>()(
  persist(
    (set, get) => ({
      mode: "browser",
      drawerConsent: null,
      usbSupported: isUsbSupported(),
      connected: false,
      lastError: null,

      setMode: (mode) => set({ mode }),
      setAutoDrawerKick: (value) => {
        const binding = currentDrawerBinding();
        set({ drawerConsent: value === true && binding && !window.ezposDesktop ? { binding } : null });
      },
      refresh: () =>
        set({ connected: usbPrinterConnected(), usbSupported: isUsbSupported() }),

      connect: async () => {
        const result = await connectUsbPrinter();
        set({
          connected: result.ok,
          lastError: result.ok ? null : (result.error ?? null),
        });
        return {
          ok: result.ok,
          mode: "usb" as const,
          ...(result.error !== undefined ? { error: result.error } : {}),
        };
      },

      disconnect: () => {
        disconnectUsbPrinter();
        set({ connected: false });
      },

      printReceipt: async (payload, browserFallback) => {
        if (get().mode === "usb") {
          const result = await printReceiptUsb(payload);
          if (result.ok) return { ok: true, mode: "usb" };
          // Fall back only if no USB transfer could have reached the printer.
          set({
            lastError: result.error ?? "USB printing failed.",
            connected: usbPrinterConnected(),
          });
          if(result.uncertain)return {...result, mode:"usb"};
          const ok = await browserFallback();
          return {
            ok,
            mode: "browser",
            ...(result.error !== undefined ? { error: result.error } : {}),
          };
        }
        const ok = await browserFallback();
        return { ok, mode: "browser" };
      },

      kickDrawer: async (browserFallback) => {
        if (get().mode === "usb") {
          const result = await kickDrawerUsb();
          if (result.ok) return { ok: true, mode: "usb" };
          set({
            lastError: result.error ?? "Drawer kick failed.",
            connected: usbPrinterConnected(),
          });
          if (browserFallback) {
            const ok = await browserFallback();
            return {
              ok,
              mode: "browser",
              ...(result.error !== undefined ? { error: result.error } : {}),
            };
          }
          return {
            ok: false,
            mode: "usb",
            ...(result.error !== undefined ? { error: result.error } : {}),
          };
        }
        // Browser mode has no physical drawer path — the caller decides
        // (the bridge terminal path is preferred before reaching here).
        if (browserFallback) {
          const ok = await browserFallback();
          return { ok, mode: "browser" };
        }
        return {
          ok: false,
          mode: "browser",
          error:
            "Connect a USB receipt printer or pair a hardware terminal — drawer kick over the browser is not available.",
        };
      },
    }),
    {
      name: "ezpos-hardware",
      // Old profiles persisted a default-on switch with no record of consent.
      // Only carry the print mode across reloads, never a live device or grant.
      partialize: state => ({ mode: state.mode }),
      merge: (saved, state) => ({
        ...state,
        mode: (saved as { mode?: unknown } | null)?.mode === "usb" ? "usb" : "browser",
        drawerConsent: null,
      }),
    },
  ),
);

export function activeDrawerConsent(state = useHardwareStore.getState()) {
  const consent = state.drawerConsent;
  return consent && consent.binding === currentDrawerBinding() ? consent : null;
}

/** Builds the ReceiptPrintPayload from the receipt data the POS already has. */
export function toPrintPayload(receipt: {
  items: { productName: string; quantity: number; unitPrice: number; lineTotal: number }[];
  subtotal: number;
  discount: number;
  vat: number;
  finalTotal: number;
  deliveryFee?: number;
  customer?: unknown;
  cashierName?: string | null;
}, shopName: string, footer: string | null): ReceiptPrintPayload {
  return {
    shopName,
    lines: receipt.items.map((item) => ({
      name: item.productName,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
    })),
    subtotal: receipt.subtotal,
    discount: receipt.discount,
    vat: receipt.vat,
    finalTotal: receipt.finalTotal,
    ...(receipt.deliveryFee === undefined ? {} : { deliveryFee: receipt.deliveryFee }),
    footer,
    cashier: null,
  };
}

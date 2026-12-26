import { useCallback, useRef } from "react";
import i18next from "i18next";
import "@/i18n/index.js";
import type { SaleReceiptData } from "../types/receipt.types.js";
import { useReceiptSettingsStore } from "../stores/useReceiptSettingsStore.js";
import { toast } from "@/components/ui/toast";
import { useHardwareStore, toPrintPayload } from "@/hardware/deviceManager";
import {
  renderReceiptHtml,
  type ReceiptRenderInput,
} from "@/features/receipt-settings/public/receipt.js";
import {
  renderInvoiceHtml,
  type InvoiceRenderInput,
} from "@/features/receipt-settings/public/invoice.js";
import {
  normalizeInvoiceConfig,
  normalizeReceiptConfig,
  type DocumentBranding,
  type InvoiceConfig,
  type ReceiptConfig,
} from "@/features/receipt-settings/public/settings.js";

import { dispatchReceipt } from "@/hardware/receiptQueue";
import { currentTerminalId } from "@/auth/terminalBinding";
import { sendPrintJob, usesReceiptPrinter } from "@/features/hardware/public/printing";
import { receiptBitmap } from "../receiptBitmap";

const FALLBACK_BRANDING: DocumentBranding = {
  name: "ezPos Store",
  phone: null,
  email: null,
  address: null,
  website: null,
  vatBin: null,
  tagline: null,
  logoUrl: null,
  currency: "BDT",
};

/**
 * Branding for a receipt: prefer the server-embedded business profile; fall
 * back to the local receipt settings store for receipts created before the
 * customization module existed (or offline).
 */
export function resolveBranding(receipt: SaleReceiptData): DocumentBranding {
  if (receipt.business) {
    return { ...FALLBACK_BRANDING, ...receipt.business };
  }
  const s = useReceiptSettingsStore.getState().settings;
  return {
    name: s.shopName || FALLBACK_BRANDING.name,
    phone: s.phone || null,
    email: null,
    address: s.address || null,
    website: null,
    vatBin: null,
    tagline: s.tagline || null,
    logoUrl: s.logoUrl ?? null,
    currency: FALLBACK_BRANDING.currency,
  };
}

/**
 * Active receipt template: the server-embedded config validated and
 * default-filled; receipts without embedded settings (legacy/offline) map
 * the old localStorage fields onto the config shape.
 */
export function resolveReceiptConfig(receipt: SaleReceiptData): ReceiptConfig {
  if (receipt.documentSettings?.sales_receipt !== undefined) {
    return normalizeReceiptConfig(receipt.documentSettings.sales_receipt);
  }
  const s = useReceiptSettingsStore.getState().settings;
  return normalizeReceiptConfig({
    paperWidth: s.paperWidth === "58mm" ? "58mm" : "80mm",
    visibility: {
      customerName: s.showCustomerInfo,
      customerPhone: s.showCustomerInfo,
    },
    text: {
      title: s.headerMessage || "Sales Receipt",
      footerMessage: s.footerMessage,
      additionalMessage: s.returnPolicy,
    },
    print: { autoPrintOnSale: s.autoPrintOnSale },
  });
}

export function resolveInvoiceConfig(receipt: SaleReceiptData): InvoiceConfig {
  if (receipt.documentSettings?.sales_invoice !== undefined) {
    return normalizeInvoiceConfig(receipt.documentSettings.sales_invoice);
  }
  return normalizeInvoiceConfig({});
}

/**
 * Writes a standalone document into a hidden iframe and opens the print
 * dialog. Exported since Phase P1: the purchase order document dialog
 * prints its server-rendered HTML through the same flow (one print
 * pipeline for every document type).
 */
export function printHtmlInIframe(html: string, cleanupDelayMs = 1500): void {
  const iframe = document.createElement("iframe");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.visibility = "hidden";
  iframe.setAttribute("aria-hidden", "true");
  document.body.appendChild(iframe);

  const frameDoc = iframe.contentWindow?.document;
  if (!frameDoc) {
    document.body.removeChild(iframe);
    return;
  }

  frameDoc.open();
  frameDoc.write(html);
  frameDoc.close();

  setTimeout(() => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } catch (e) {
      console.error("Print invocation error:", e);
    } finally {
      setTimeout(() => {
        if (document.body.contains(iframe)) {
          document.body.removeChild(iframe);
        }
      }, cleanupDelayMs);
    }
  }, 250);
}

export interface PrintReceiptOptions {
  paperWidth?: "58mm" | "80mm";
  /** Draft overrides (test print from the settings page). */
  config?: Partial<ReceiptConfig>;
  branding?: DocumentBranding;
  copies?: number;
  isAutoPrint?: boolean;
  reprint?: boolean;
  /** Return true when the visible dialog announced the result. */
  onBridgeNotice?: (notice: ReceiptBridgeNotice) => boolean;
}

export interface ReceiptBridgeNotice {
  saleId: number;
  type: "info" | "warning";
  title: string;
  description: string;
}

export function usePrintReceipt() {
  const settings = useReceiptSettingsStore((s) => s.settings);
  const isPrintingRef = useRef(false);

  const printReceipt = useCallback(
    async (
      receipt: SaleReceiptData,
      options?: PrintReceiptOptions,
    ): Promise<boolean> => {
      if (
        !receipt ||
        receipt.saleId === undefined ||
        receipt.saleId === null
      ) {
        console.warn("Print receipt called without valid receipt data");
        return false;
      }

      const key = JSON.stringify([receipt.saleId, receipt.invoiceNumber, receipt.createdAt ?? receipt.saleDate]);
      const notify = (type: ReceiptBridgeNotice["type"], title: string, description: string) => {
        // A delayed result still needs an invoice reference after the cashier moves on.
        if (options?.onBridgeNotice?.({ saleId: receipt.saleId, type, title, description })) return;
        toast.add({ title, description, type, priority: type === "warning" ? "high" : "low",
          timeout: type === "warning" ? 12000 : 7000 });
      };
      const desktop = window.ezposDesktop;
      if (desktop) {
        const invoice = options?.reprint ? "COPY " + receipt.invoiceNumber : receipt.invoiceNumber;
        return dispatchReceipt(`desktop:${desktop.terminalId}:${key}`, !!options?.isAutoPrint, async () => {
          try {
            await desktop.print(receipt.saleId, !!options?.reprint);
          } catch (error) {
            const reason = error instanceof Error ? error.message : "";
            const detail = reason.includes("PAPER_OUT") ? "receiptPaperOut"
              : reason.includes("UNAVAILABLE") ? "receiptUnavailable" : "receiptUncertain";
            notify("warning", i18next.t("saleSuccess:receiptWarning", { invoice }), i18next.t(`saleSuccess:${detail}`));
            return false;
          }
          notify("info", i18next.t("saleSuccess:receiptQueued", { invoice }), i18next.t("saleSuccess:receiptCheck"));
          return true;
        });
      }
      const terminal = currentTerminalId();
      const bridge = usesReceiptPrinter();
      if (options?.reprint) receipt={...receipt,invoiceNumber:"COPY "+receipt.invoiceNumber};
      const dispatch=async()=>{
      if (isPrintingRef.current && !options?.isAutoPrint) return false;
      isPrintingRef.current = true;

      try {
        const branding = options?.branding ?? resolveBranding(receipt);
        const activeConfig = resolveReceiptConfig(receipt);
        const config: ReceiptConfig = {
          ...activeConfig,
          ...(options?.config ?? {}),
          layout: { ...activeConfig.layout, ...(options?.config?.layout ?? {}) },
          visibility: {
            ...activeConfig.visibility,
            ...(options?.config?.visibility ?? {}),
          },
          text: { ...activeConfig.text, ...(options?.config?.text ?? {}) },
          print: { ...activeConfig.print, ...(options?.config?.print ?? {}) },
        };
        if (options?.paperWidth) {
          config.paperWidth = options.paperWidth;
        }
        if (options?.copies) {
          config.print.copies = options.copies;
        }

        if (terminal !== currentTerminalId() || bridge !== usesReceiptPrinter()) {
          toast.add({title: "Printer assignment changed. Verify the counter before printing.", type: "warning"});
          return false;
        }
        if (bridge && receipt.saleId > 0 && !options?.config) {
          let bitmap: string;
          try {
            bitmap = await receiptBitmap(receipt, branding.name, config.text.footerMessage ?? "");
            if (!usesReceiptPrinter()) throw new Error("Printer assignment changed.");
          } catch (error) {
            toast.add({title: "Receipt could not be rendered. Nothing was sent to the printer.",
              description: error instanceof Error ? error.message : "Check receipt settings.", type:"warning"});
            return false;
          }
          try {
            await sendPrintJob({ type: "print_receipt", saleId: receipt.saleId,
              automatic: !!options?.isAutoPrint, bitmap }, terminal);
          } catch (error) {
            notify("warning", i18next.t("saleSuccess:receiptWarning", {
              invoice: receipt.invoiceNumber, defaultValue: "Check receipt {{invoice}}. Do not take payment again.",
            }), error instanceof Error && error.message ? error.message : i18next.t("saleSuccess:receiptUncertain", {
              defaultValue: "The receipt may still print. Check the Windows queue and paper before making a copy.",
            }));
            return false;
          }
          notify("info", i18next.t("saleSuccess:receiptQueued", {
            invoice: receipt.invoiceNumber, defaultValue: "Windows queued receipt {{invoice}}",
          }), i18next.t("saleSuccess:receiptCheck", {
            defaultValue: "Check the printout and Windows queue before making a copy. Do not take payment again.",
          }));
          return true;
        }

        // Hardware path (Module 9): a connected USB thermal printer prints
        // directly. A missing device can use the browser. An uncertain
        // transfer needs physical verification before a manual copy.
        const hardware = useHardwareStore.getState();
        if (hardware.mode === "usb") {
          const payload = toPrintPayload(
            receipt,
            branding.name,
            config.text.footerMessage,
          );
          // P3 Phase 4 (N1-02): the ESC/POS encoder degrades every char above
          // 0xFF to '?' — Bangla (or any non-Latin-1) receipt text would
          // print as garbage. Detect once; if anything non-Latin-1 is
          // present, SKIP the USB attempt entirely (never silently print
          // unreadable characters) and use the browser-print fallback, which
          // renders full Unicode. The cashier gets a one-line explanation.
          const usbBlockedByUnicode = [
            payload.shopName,
            payload.footer ?? "",
            payload.cashier ?? "",
            ...payload.lines.map((l) => l.name),
          ].some((text) => /[\u0080-\uFFFF]/.test(text));
          if (usbBlockedByUnicode) {
            toast.add({
              title: "USB printer can't render this receipt",
              description:
                "The receipt contains characters (e.g. Bangla) the ESC/POS path can't encode — opened the browser print dialog instead. Change the printer language or keep receipts English for USB printing.",
              type: "warning",
            });
          } else {
            const result = await hardware.printReceipt(
              payload,
              async () => false, // no-op: the browser fallback is below
            );
            if (result.uncertain) {
              toast.add({title:"Verify the printer before making a copy",description:"The USB transfer was interrupted. Check the last receipt.",type:"warning"});
              return false;
            }
            if (result.ok && result.mode === "usb") {
              return true;
            }
          }
          // Fall through to the browser print below.
        }

        const renderInput: ReceiptRenderInput = {
          receipt,
          branding,
          config,
        };
        const { html } = await renderReceiptHtml(renderInput);
        printHtmlInIframe(html);
        return true;
      } finally {
        await new Promise(resolve=>setTimeout(resolve,400));
        isPrintingRef.current=false;
      }
      };
      return dispatchReceipt(key, !!options?.isAutoPrint, dispatch).catch(()=>{
        toast.add({title:"Check the last receipt before making a copy",type:"warning"});
        return false;
      });
    },
    [settings],
  );

  const printInvoice = useCallback(
    async (
      receipt: SaleReceiptData,
      options?: {
        config?: Partial<InvoiceConfig>;
        branding?: DocumentBranding;
      },
    ): Promise<boolean> => {
      if (!receipt) {
        console.warn("Print invoice called without valid receipt data");
        return false;
      }
      if (isPrintingRef.current) {
        return false;
      }
      isPrintingRef.current = true;

      try {
        const branding = options?.branding ?? resolveBranding(receipt);
        const activeConfig = resolveInvoiceConfig(receipt);
        const config: InvoiceConfig = {
          ...activeConfig,
          ...(options?.config ?? {}),
          visibility: {
            ...activeConfig.visibility,
            ...(options?.config?.visibility ?? {}),
          },
          text: { ...activeConfig.text, ...(options?.config?.text ?? {}) },
        };
        const { html } = renderInvoiceHtml({ receipt, branding, config });
        printHtmlInIframe(html);
        return true;
      } finally {
        setTimeout(() => {
          isPrintingRef.current = false;
        }, 400);
      }
    },
    [],
  );

  return { printReceipt, printInvoice, settings };
}

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n/index.js";
import { usesReceiptPrinter } from "@/features/hardware/public/printing";
import { ReceiptPaperControl, useReceiptPaused } from "@/features/hardware/public/receipt-paper";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog.js";
import { Button } from "@/components/ui/button.js";
import { Printer, Settings2, Loader2 } from "lucide-react";
import { Link } from "react-router";
import type { SaleReceiptData } from "../../types/receipt.types.js";
import { usePrintReceipt } from "../../hooks/usePrintReceipt.js";
import { HardwareSettings } from "./HardwareSettings.js";
import { usePermissions } from "@/hooks/usePermissions.js";
import {
  normalizeInvoiceConfig,
  normalizeReceiptConfig,
} from "@/features/receipt-settings/public/settings.js";
import { renderReceiptHtml } from "@/features/receipt-settings/public/receipt.js";
import { renderInvoiceHtml } from "@/features/receipt-settings/public/invoice.js";
import { resolveBranding, resolveInvoiceConfig, resolveReceiptConfig } from "../../hooks/usePrintReceipt.js";

type PreviewMode = "58mm" | "80mm" | "invoice";

interface ReceiptPrintDialogProps {
  receipt: SaleReceiptData | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Preview & print dialog used from the sales history and the post-sale
 * success dialog. The preview shows the browser template. Bridge receipts
 * use a compact 80 mm raster, regardless of the browser preview width.
 */
export function ReceiptPrintDialog({
  receipt,
  open,
  onOpenChange,
}: ReceiptPrintDialogProps) {
  const { printReceipt, printInvoice } = usePrintReceipt();
  const { t } = useTranslation();
  const { hasPermission } = usePermissions();
  const canCustomize = hasPermission("receipt_settings.view");
  const [mode, setMode] = useState<PreviewMode>("80mm");
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  useEffect(() => {
    if (!open || !receipt) return;
    setMode((prev) => {
      if (prev === "invoice") return prev;
      const cfg = resolveReceiptConfig(receipt);
      return cfg.paperWidth;
    });
  }, [open, receipt]);

  // Live preview: the exact document that will print.
  useEffect(() => {
    if (!open || !receipt) {
      setPreviewHtml(null);
      return;
    }
    let cancelled = false;
    setRendering(true);
    const timer = setTimeout(async () => {
      try {
        if (mode === "invoice") {
          const config = resolveInvoiceConfig(receipt);
          const result = renderInvoiceHtml({
            receipt,
            branding: resolveBranding(receipt),
            config,
          });
          if (!cancelled) setPreviewHtml(result.html);
        } else {
          const config = {
            ...resolveReceiptConfig(receipt),
            paperWidth: mode,
            print: { ...resolveReceiptConfig(receipt).print, copies: 1 },
          };
          const result = await renderReceiptHtml({
            receipt,
            branding: resolveBranding(receipt),
            config,
            copies: 1,
          });
          if (!cancelled) setPreviewHtml(result.html);
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, receipt, mode]);

  const receiptsPaused = useReceiptPaused();
  if (!receipt) return null;
  const bridge = open && mode !== "invoice" && !window.ezposDesktop && receipt.saleId > 0 && (receiptsPaused || usesReceiptPrinter());

  const handlePrint = () => {
    if (mode === "invoice") {
      void printInvoice(receipt);
    } else {
      void printReceipt(receipt, { paperWidth: mode,reprint:true });
    }
  };

  const paperWidthCss =
    mode === "58mm" ? "58mm" : mode === "80mm" ? "80mm" : "210mm";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[95dvh] w-[95vw] sm:max-w-2xl overflow-y-auto flex flex-col gap-0 p-0">
        <DialogHeader className="p-4 pr-14 border-b shrink-0 flex flex-row flex-wrap items-center justify-between space-y-0">
          <div>
            <DialogTitle className="text-lg font-bold">
              Document Preview & Print
            </DialogTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Invoice #{receipt.invoiceNumber} • ৳{receipt.finalTotal.toFixed(2)}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {canCustomize && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1 text-xs"
                render={
                  <Link to="/settings/receipt" onClick={() => onOpenChange(false)} />
                }
              >
                <Settings2 className="size-3.5" />
                Customize
              </Button>
            )}
          </div>
        </DialogHeader>

        {/* Document mode tabs */}
        <div className="px-4 py-2 bg-muted/40 border-b flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground font-medium">Document:</span>
            {(["58mm", "80mm", "invoice"] as PreviewMode[]).map((m) => (
              <Button
                key={m}
                type="button"
                variant={mode === m ? "default" : "outline"}
                size="sm"
                className="h-7 text-xs px-2.5 uppercase"
                onClick={() => setMode(m)}
              >
                {m === "invoice" ? "Invoice (A4)" : m}
              </Button>
            ))}
          </div>

          {!bridge && <span className="text-muted-foreground hidden sm:inline">
            Same layout as your saved template
          </span>}
        </div>

        {/* Hardware settings (USB printer mode) */}
        <div className="px-4 py-2 border-b shrink-0">
          <HardwareSettings />
        </div>

        {/* Scrollable Preview Area */}
        <div className="min-h-48 flex-auto overflow-auto p-4 bg-zinc-100 flex">
          {previewHtml ? (
            <iframe
              title="Receipt preview"
              srcDoc={previewHtml}
              className="mx-auto shrink-0 rounded-sm border border-zinc-300 bg-white shadow-lg"
              style={{ width: paperWidthCss, minHeight: "320px", height: "60vh" }}
              sandbox="allow-same-origin"
            />
          ) : (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Rendering preview…
            </div>
          )}
        </div>

        <DialogFooter className="p-3 border-t bg-background shrink-0 flex sm:justify-between items-center gap-2">
          <div className={bridge ? "text-sm" : "text-xs text-muted-foreground hidden sm:block"}>
            {bridge && receiptsPaused ? <ReceiptPaperControl /> : bridge ? t("saleSuccess:receiptBridgeRoute", {
              defaultValue: "The Windows bridge uses 80 mm paper. Check the queue and printout before making a copy.",
            }) : rendering
              ? "Rendering…"
              : "Prints via the browser dialog to your configured printer"}
          </div>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              Close
            </Button>
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              onClick={handlePrint}
              disabled={bridge && receiptsPaused}
            >
              <Printer className="size-4" />
              {mode === "invoice" ? "Print Invoice" : "Print Receipt"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

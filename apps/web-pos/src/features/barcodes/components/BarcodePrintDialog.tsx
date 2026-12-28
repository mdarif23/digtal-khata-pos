import { useState } from "react";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { PermissionButton } from "@/components/common/PermissionGuard";
import {
  layoutLabels,
  type LabelConfig,
  type LabelItem,
  type LabelSize,
} from "../labelTemplates.js";
import { printLabelHtml, renderLabelPagesHtml, withPageSize } from "../labelRenderer.js";
import { downloadLabelsPdf } from "../labelPdf.js";
import { logPrintJobApi } from "../barcode.api.js";
import { labelBitmap } from "../labelBitmap.js";
import { LabelPreflightError, sendPrintJob, usesLabelPrinter } from "@/features/hardware/public/printing";
import { currentTerminalId } from "@/auth/terminalBinding";

interface PrintDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: LabelItem[];
  size: LabelSize;
  config: LabelConfig;
  copiesPerItem: number;
  shopName: string | null;
  logoDataUrl: string | null;
  /** Called after a successful print/PDF for reprint bookkeeping. */
  onPrinted?: () => void;
}

/**
 * Label printing: browser print (exact @page mm — print at 100% scale!) and
 * PDF download (vector barcodes via jsPDF + svg2pdf). Both paths render the
 * SAME document, so output cannot drift. Requires products.print_labels.
 */
export function BarcodePrintDialog(props: PrintDialogProps) {
  const [busy, setBusy] = useState<"print" | "pdf" | null>(null);
  const bridge = usesLabelPrinter();
  const [warning, setWarning] = useState("");

  async function buildHtml(): Promise<{ html: string; width: number; height: number; count: number } | null> {
    if (props.items.length === 0) {
      toast.add({ title: "Select at least one item to print.", type: "error" });
      return null;
    }
    const queue = props.items.flatMap((item) =>
      Array.from({ length: props.copiesPerItem }, () => item),
    );
    const pages = layoutLabels(queue, props.size, props.config);
    const html = await renderLabelPagesHtml(pages, props.config, {
      shopName: props.shopName,
      logoDataUrl: props.logoDataUrl,
    });
    return {
      html,
      width: pages[0]?.pageWidthMm ?? props.size.widthMm,
      height: pages[0]?.pageHeightMm ?? props.size.heightMm,
      count: queue.length,
    };
  }

  async function onPrint() {
    setBusy("print");
    setWarning("");
    try {
      if (bridge) {
        const terminal = currentTerminalId();
        if (props.size.id !== "50x38") throw new Error("Select 50 × 38 mm for this label queue or download a PDF.");
        if (!props.items.length || props.items.length > 50 || !Number.isInteger(props.copiesPerItem)
          || props.copiesPerItem < 1 || props.copiesPerItem > 50) {
          throw new Error("Print up to 50 products and 50 copies per product at a time.");
        }
        const images = await Promise.all(props.items.map(item =>
          labelBitmap(item, props.config, props.shopName ?? "", props.logoDataUrl ?? undefined)));
        let completed = 0;
        try {
          for (const bitmap of images) {
            if (!usesLabelPrinter()) throw new Error("Label printer assignment changed.");
            await sendPrintJob({ type: "print_label", bitmap, copies: props.copiesPerItem }, terminal);
            completed++;
          }
        } catch (error) {
          if (error instanceof LabelPreflightError) {
            const prior = completed > 0
              ? ` Windows accepted ${completed} of ${images.length} jobs. Check those labels before printing only the missing ones.`
              : "";
            setWarning(error.message + prior);
            return;
          }
          throw new Error(
            `Windows acknowledged ${completed} of ${images.length} label jobs. ` +
            "Queued labels may print when the printer reconnects. " +
            `Check the Windows queue and printed labels before retrying. ${getErrorMessage(error)}`,
          );
        }
      } else {
        const built = await buildHtml();
        if (!built) return;
        printLabelHtml(withPageSize(built.html, built.width, built.height));
      }
      const logged = await logPrintJobApi({
        variantCount: props.items.length,
        copies: props.copiesPerItem,
        template: props.size.id,
      });
      if (!logged) {
        // A failed history write must not invite a second physical dispatch.
        toast.add({
          title: "Labels sent to print, but history was not saved",
          description: "Check the labels before printing again.",
          type: "warning",
        });
      }
      props.onPrinted?.();
      if (bridge) props.onOpenChange(false);
    } catch (error) {
      toast.add({
        title: getErrorMessage(error),
        type: "error",
        priority: "high",
      });
    } finally {
      setBusy(null);
    }
  }

  async function onPdf() {
    setBusy("pdf");
    try {
      const queue = props.items.flatMap((item) =>
        Array.from({ length: props.copiesPerItem }, () => item),
      );
      const pages = layoutLabels(queue, props.size, props.config);
      await downloadLabelsPdf(pages, props.config, {
        shopName: props.shopName,
        logoDataUrl: props.logoDataUrl,
      }, `ezpos-labels-${props.size.id}-${new Date().toISOString().slice(0, 10)}.pdf`);
      await logPrintJobApi({
        variantCount: props.items.length,
        copies: props.copiesPerItem,
        template: `${props.size.id}-pdf`,
      });
      props.onPrinted?.();
    } catch (error) {
      toast.add({
        title: getErrorMessage(error),
        type: "error",
        priority: "high",
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open={props.open} onOpenChange={open => {
      if (!open) setWarning("");
      props.onOpenChange(open);
    }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Print labels</DialogTitle>
          <DialogDescription>
            {props.items.length} item(s) × {props.copiesPerItem} copy/copies on{" "}
            {props.size.label}. {bridge ? "The bridge will use the assigned 50 × 38 mm label printer." :
              "Use 100% scale (Actual size) for scannable barcodes."}
          </DialogDescription>
        </DialogHeader>
        {warning && <p role="alert" className="text-sm font-medium text-destructive">{warning}</p>}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => { setWarning(""); props.onOpenChange(false); }}>
            Cancel
          </Button>
          <Button variant="outline" disabled={busy !== null} onClick={() => void onPdf()}>
            {busy === "pdf" ? <Spinner className="size-4" /> : null} Download PDF
          </Button>
          <PermissionButton
            permission="products.print_labels"
            disabled={busy !== null || !!warning}
            onClick={() => void onPrint()}
          >
            {busy === "print" ? <Spinner className="size-4" /> : null} Print labels
          </PermissionButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

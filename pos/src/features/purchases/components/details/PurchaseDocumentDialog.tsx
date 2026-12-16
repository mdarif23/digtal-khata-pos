import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { Download, Printer } from "lucide-react";
import { printHtmlInIframe } from "@/features/pos/hooks/usePrintReceipt.js";
import {
  downloadPurchaseDocumentPdfApi,
  getPurchaseDocumentHtmlApi,
} from "../../purchaseComms.api.js";

interface PurchaseDocumentDialogProps {
  purchaseId: number | null;
  purchaseOrderNumber: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Purchase order document preview (Phase P1). The preview iframe shows the
 * SAME server-rendered HTML the PDF engine receives, so what the user sees
 * is exactly what prints and what the supplier receives. Print goes through
 * the shared hidden-iframe pipeline; download fetches the server PDF.
 */
export function PurchaseDocumentDialog({
  purchaseId,
  purchaseOrderNumber,
  open,
  onOpenChange,
}: PurchaseDocumentDialogProps) {
  const [downloading, setDownloading] = useState(false);

  const documentQuery = useQuery({
    queryKey: ["purchases", "document", purchaseId],
    queryFn: () => getPurchaseDocumentHtmlApi(purchaseId!),
    enabled: open && purchaseId !== null,
    staleTime: 30_000,
  });

  const html = documentQuery.data ?? null;

  const handlePrint = () => {
    if (!html) return;
    printHtmlInIframe(html);
    onOpenChange(false);
  };

  const handleDownload = async () => {
    if (purchaseId === null) return;
    setDownloading(true);
    try {
      await downloadPurchaseDocumentPdfApi(purchaseId, purchaseOrderNumber);
    } catch {
      toast.add({
        type: "error",
        title: "Download failed",
        description: "Could not download the PDF. Choose Print, then Save as PDF in your browser.",
      });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[95dvh] w-[95vw] max-w-3xl flex-col overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b p-4">
          <DialogTitle>Purchase order preview</DialogTitle>
          <DialogDescription>
            {purchaseOrderNumber}
            {" · "}
            what you see here is exactly what prints and what the PDF
            contains
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-hidden bg-muted/30 p-3">
          {documentQuery.isLoading || !html ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              {documentQuery.isError
                ? "Could not load the document."
                : "Rendering document…"}
            </div>
          ) : (
            <iframe
              title={`Purchase order ${purchaseOrderNumber} preview`}
              data-testid="purchase-document-preview"
              srcDoc={html}
              className="h-full min-h-[60vh] w-full rounded-md border bg-white"
            />
          )}
        </div>

        <DialogFooter className="shrink-0 gap-2 border-t p-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleDownload()}
            disabled={purchaseId === null || downloading}
            data-testid="purchase-document-download"
          >
            <Download />
            {downloading ? "Preparing…" : "Download PDF"}
          </Button>
          <Button
            type="button"
            onClick={handlePrint}
            disabled={!html}
            data-testid="purchase-document-print"
          >
            <Printer />
            Print
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

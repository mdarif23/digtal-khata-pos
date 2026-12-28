import { useLayoutEffect, useRef, useState } from "react";
import { stockAge } from "@ezpos/pos-core";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createWedgeDetector } from "@/features/barcodes/public/scanner";
import { thermalLabelBitmap, type LabelItem } from "@/features/barcodes/public/thermal-label";
import type { ProductType } from "@/features/products/public/catalog-types";
import { buildVariantOptionsLabel } from "@/lib/variantDisplay";
import { productCatalogScope } from "../../public/catalog-scope";

function choices(products: ProductType[]): LabelItem[] {
  const items: LabelItem[] = [];
  for (const product of products) {
    if (!product.id || product.status !== "active") continue;
    for (const variant of product.variants) {
      if (!variant.id || variant.status !== "active" || !variant.barcode?.trim()) continue;
      const price = Number(variant.sellingPrice);
      if (!Number.isFinite(price) || price < 0) continue;
      items.push({
        variantId: variant.id, productId: product.id, productName: product.name,
        variantLabel: buildVariantOptionsLabel(variant.options) || null,
        sku: variant.sku, barcode: variant.barcode, sellingPrice: price,
        barcodeFormat: "barcodeFormat" in variant && typeof variant.barcodeFormat === "string"
          ? variant.barcodeFormat : null,
      });
    }
  }
  return items;
}

function nativeFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/\bLABEL_OFFLINE\b/.test(message)) return "Label printer offline. Nothing sent. Check power, the USB cable and the Windows queue before retrying.";
  if (/\bLABEL_UNVERIFIED\b/.test(message)) return "Label printer status unconfirmed. Nothing sent. Check the connection and Windows queue.";
  if (/\bLABEL_ATTENTION\b/.test(message)) return "Label printer needs attention. Nothing sent. Check the cover, labels and queued jobs.";
  if (/\bPAPER_OUT\b/.test(message)) return "Load the labels, close the cover and check the queue.";
  if (/\bUNAVAILABLE\b/.test(message)) return "Check the assigned label printer, connection and Windows queue.";
  if (/\bBUSY\b/.test(message)) return "The label printer is busy. Check the current job before printing again.";
  return "Label outcome uncertain. Check the sticker and Windows queue before making another copy.";
}

export function WindowsLabelDialog({ products, checkedAt, close }: {
  products: ProductType[];
  checkedAt: number | undefined;
  close: () => void;
}) {
  const [scope] = useState(productCatalogScope);
  const [wedge] = useState(() => createWedgeDetector({ acceptTab: true }));
  const [selection, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const attempted = useRef(false);
  const items = choices(products);
  const item = items.find(row => JSON.stringify(row) === selection);
  const ready = stockAge(checkedAt) === "fresh" && scope === productCatalogScope() && !!window.ezposDesktop?.printLabel;
  const current = useRef(false);
  useLayoutEffect(() => {
    current.current = ready && !!item;
    return () => { current.current = false; };
  }, [ready, item]);

  async function print() {
    const desktop = window.ezposDesktop;
    if (!desktop?.printLabel || !item || !ready || attempted.current) return;
    attempted.current = true;
    setBusy(true);
    let dispatched = false;
    try {
      const bitmap = await thermalLabelBitmap(item);
      if (!current.current || desktop !== window.ezposDesktop || scope !== productCatalogScope() ||
          stockAge(checkedAt) !== "fresh") throw Error("Catalog changed.");
      dispatched = true;
      await desktop.printLabel(bitmap);
      setNotice({ ok: true, message: "One label sent to the Windows queue. Check the sticker before printing again." });
    } catch (error) {
      setNotice({ ok: false, message: dispatched ? nativeFailure(error)
        : "No label sent. Refresh the catalog and check the product barcode and label size." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
      <DialogContent data-hotkey-ignore showCloseButton={!busy}
        onKeyDownCapture={event => {
          // A scanner terminator must never activate the focused print button.
          if (wedge.feed(event.key, event.timeStamp).action === "scan") event.preventDefault();
        }}>
        <DialogHeader>
          <DialogTitle>Print one 50 × 38 mm label</DialogTitle>
          <DialogDescription>Choose a product from the current page. Each label uses the primary barcode and catalog price.</DialogDescription>
        </DialogHeader>
        <label className="grid min-w-0 gap-2">
          Product and variant
          <select className="w-full min-w-0 rounded-md border bg-background px-2 py-2"
            disabled={!ready || busy || !!notice} value={item ? selection : ""}
            onChange={event => select(event.target.value)}>
            <option value="">Select a barcode</option>
            {items.map(row => <option key={row.variantId} value={JSON.stringify(row)}>
              {row.productName} {row.variantLabel} · {row.sku} · {row.barcode}
            </option>)}
          </select>
        </label>
        {item && <p className="break-words font-medium">{item.barcode} · ৳ {item.sellingPrice.toFixed(2)}</p>}
        {notice ? <p role={notice.ok ? "status" : "alert"}>{notice.message}</p>
          : !ready ? <p role="alert">Reconnect and refresh the catalog before printing.</p>
          : items.length === 0 ? <p role="status">No active barcodes on this page. Search for another product.</p>
          : selection && !item && <p role="alert">Product changed. Select the barcode again.</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={close}>{notice ? "Done" : "Cancel"}</Button>
          <Button type="button" disabled={!ready || !item || busy || !!notice} onClick={() => void print()}>
            {busy ? "Sending…" : "Print one label"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { isBarcodeFormat, validateBarcode } from "../barcodeFormats.js";
import { defaultConfigFor, labelSizeById, type LabelItem } from "../labelTemplates.js";

export type { LabelItem };

export async function thermalLabelBitmap(item: LabelItem) {
  const { barcode, barcodeFormat } = item;
  if (barcodeFormat !== null && !isBarcodeFormat(barcodeFormat)) throw Error("Unsupported barcode format.");
  // Catalog pages can omit format. Retain GTIN detection and use compact
  // CODE128 for internal codes such as EZ000000000002.
  const code = validateBarcode(barcode, barcodeFormat ?? "code128");
  if (!code.valid || code.normalized !== barcode) throw Error(code.error ?? "Check the product barcode.");
  const { labelBitmap } = await import("../labelBitmap.js");
  return labelBitmap({ ...item, barcodeFormat: code.format ?? null },
    defaultConfigFor(labelSizeById("50x38"), null), "");
}

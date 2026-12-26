import { expect, it, vi } from "vitest";
import { thermalLabelBitmap } from "../public/thermal-label";

const bitmap = vi.hoisted(() => vi.fn());
vi.mock("../labelBitmap.js", () => ({ labelBitmap: bitmap }));

it("selects a 50 × 38 label, preserves internal codes and refuses invalid retail check digits", async () => {
  const item = { productId: 7, productName: "Widget", variantId: 11, sku: "SMALL", sellingPrice: 123,
    variantLabel: null, barcode: "EZ000000000002", barcodeFormat: null };
  await thermalLabelBitmap(item);
  expect(bitmap.mock.calls[0]?.[0]).toMatchObject({ barcode: item.barcode, barcodeFormat: "code128" });
  await thermalLabelBitmap({ ...item, barcode: "50381234" });
  expect(bitmap).toHaveBeenLastCalledWith(
    expect.objectContaining({ barcode: "50381234", barcodeFormat: "ean8" }),
    expect.objectContaining({ barcodeHeightMm: 12, includePrice: true }), "");
  await expect(thermalLabelBitmap({ ...item, barcode: "50381235" })).rejects.toThrow(/check digit/i);
  expect(bitmap).toHaveBeenCalledTimes(2);
});

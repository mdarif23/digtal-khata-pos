import { afterEach, describe, expect, it, vi } from "vitest";
import { labelBitmap } from "../labelBitmap.js";
import { downloadLabelsPdf } from "../labelPdf.js";
import { renderLabelPagesHtml, withPageSize } from "../labelRenderer.js";
import {
  DEFAULT_LABEL_SIZE_ID,
  expandLabelQueue,
  labelSizeById,
  layoutLabels,
  type LabelItem,
} from "../labelTemplates.js";

const pdf = vi.hoisted(() => ({
  constructorOptions: vi.fn(), addPage: vi.fn(), save: vi.fn(), text: vi.fn(), svg: vi.fn(),
  setTextColor: vi.fn(), setFontSize: vi.fn(), setFont: vi.fn(),
}));
vi.mock("jspdf", () => ({
  jsPDF: class {
    constructor(options: unknown) { pdf.constructorOptions(options); Object.assign(this, pdf); }
  },
}));
vi.mock("svg2pdf.js", () => ({ svg2pdf: pdf.svg }));

const size = labelSizeById("50x38");
const item: LabelItem = {
  productId: 1, variantId: 2, productName: "Sample", variantLabel: "Blue", sku: "SKU-1",
  barcode: "50381234", barcodeFormat: "code128", sellingPrice: 100,
};
const fields = { shopName: "Test shop", logoDataUrl: null };

function mockCanvas() {
  const pixels = new Uint8ClampedArray(392 * 296 * 4);
  const ctx = {
    fillStyle: "#fff",
    measureText: (text: string) => ({ width: text.length * 7 }),
    fillText: vi.fn(),
    fillRect(x: number, y: number, width: number, height: number) {
      for (let row = y; row < y + height; row++) {
        const offset = (row * 392 + x) * 4;
        pixels.fill(ctx.fillStyle === "#fff" ? 255 : 0, offset, offset + 4 * width);
      }
    },
    getImageData: () => ({ data: pixels }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  return ctx;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("50 × 38 mm thermal labels", () => {
  it("keeps 50 × 30 as the fallback and lays out one full-size sticker per copy", async () => {
    mockCanvas();
    expect(DEFAULT_LABEL_SIZE_ID).toBe("50x30");
    expect(labelSizeById("unknown").id).toBe(DEFAULT_LABEL_SIZE_ID);
    const pages = layoutLabels(expandLabelQueue([item], 2), size, size.defaults);
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      expect(page).toEqual({
        kind: "roll", pageWidthMm: 50, pageHeightMm: 38,
        cells: [{ item, xMm: 0, yMm: 0, widthMm: 50, heightMm: 38 }],
      });
    }
    const html = await renderLabelPagesHtml(pages, size.defaults, fields);
    expect(withPageSize(html, 50, 38)).toContain("@page { size: 50mm 38mm; margin: 0; }");
    expect(html.match(/<svg /g)).toHaveLength(2);
    expect(html).toContain("50381234");
    await downloadLabelsPdf(pages, size.defaults, fields, "labels.pdf");
    expect(pdf.constructorOptions).toHaveBeenCalledWith({ unit: "mm", format: [50, 38], orientation: "landscape" });
    expect(pdf.addPage).toHaveBeenCalledWith([50, 38], "landscape");
    expect(pdf.svg).toHaveBeenCalledTimes(2);
    expect(pdf.text).toHaveBeenCalledWith("BDT 100.00", 2, 35);
    expect(pdf.save).toHaveBeenCalledWith("labels.pdf");
  });

  it("rejects a missing barcode instead of printing the next cell's barcode", async () => {
    mockCanvas();
    const sheet = labelSizeById("a4");
    const pages = layoutLabels([{ ...item, barcodeFormat: "ean13" }, item], sheet, sheet.defaults);
    await expect(downloadLabelsPdf(pages, sheet.defaults, fields, "labels.pdf")).rejects.toThrow(/invalid barcode/i);
    expect(pdf.svg).not.toHaveBeenCalled();
    expect(pdf.save).not.toHaveBeenCalled();
  });

  it("encodes the scanned Code 128 at 3 dots per module, MSB first with white quiet zones", async () => {
    const ctx = mockCanvas();
    const bitmap = atob(await labelBitmap(item, size.defaults, fields.shopName));
    expect(bitmap).toHaveLength(49 * 296);
    const row = bitmap.slice(49 * 148, 49 * 149);
    const dots = Array.from(row, byte => byte.charCodeAt(0).toString(2).padStart(8, "0")).join("");
    const modules = "1101001110011000101110100011000101011001110010001011000100010111101100011101011";
    expect(dots).toBe("0".repeat(77) + modules.replace(/./g, "$&$&$&") + "0".repeat(78));
    expect(ctx.fillText.mock.calls.map(args => args[0])).toEqual([
      "Sample", "Blue", "SKU: SKU-1", "50381234", "৳ 100.00",
    ]);
  });

  it.each([
    ["code128", "EZ000000000001"], ["ean13", "4006381333931"], ["ean8", "96385074"],
    ["upca", "036000291452"], ["code39", "A123"], ["qr", "POS-QR-1"],
  ])("keeps a readable %s caption and produces nonblank pixels", async (barcodeFormat, barcode) => {
    const ctx = mockCanvas();
    const raw = atob(await labelBitmap({ ...item, barcodeFormat, barcode }, size.defaults, "Shop"));
    expect(raw).toHaveLength(49 * 296);
    expect(raw).not.toBe("\0".repeat(49 * 296));
    expect(ctx.fillText.mock.calls.some(args => args[0] === barcode)).toBe(true);
  });

  it("stops before dispatch when the selected fields or symbol cannot fit", async () => {
    mockCanvas();
    await expect(labelBitmap({ ...item, barcode: "A".repeat(70) }, size.defaults, "Shop")).rejects.toThrow(/too wide/);
    await expect(labelBitmap(item, { ...size.defaults, barcodeHeightMm: 30 }, "Shop")).rejects.toThrow(/label settings/);
    await expect(labelBitmap({ ...item, barcode: "4006381333932", barcodeFormat: "ean13" }, size.defaults, "Shop"))
      .rejects.toThrow(/Invalid barcode/);
  });
});

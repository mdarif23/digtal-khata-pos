import sharp from "sharp";
import JsBarcode from "jsbarcode";
import { BadRequestError } from "../../utils/handleError.js";
import type { getSaleReceipt } from "../sales/sales.service.js";

// Text comes from stored product and sale fields only. Escape Pango markup
// before shaping. One bit per dot, black = 1, MSB first on both routes.
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
async function render(text: string, width: number, size: number) {
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return sharp({ text: { text: escaped, font: "Arial Bold " + size, width, wrap: "word-char", spacing: 4 } })
    .greyscale().raw().toBuffer({ resolveWithObject: true });
}

function dots(width: number, height: number) {
  const pixels = Buffer.alloc(width / 8 * height);
  function black(x: number, y: number) {
    const index = (y * width + x) >> 3;
    pixels[index] = pixels[index]! | (128 >> (x % 8));
  }
  function place(image: Awaited<ReturnType<typeof render>>, top: number, maxHeight: number, center = true) {
    const { data, info } = image;
    if (info.width > width - 24 || info.height > maxHeight || info.height + top > height || info.channels !== 1)
      throw new BadRequestError("Document too large for the thermal printer. Use Android printing.");
    const left = center ? Math.floor((width - info.width) / 2) : 12;
    for (let y = 0; y < info.height; y++)
      for (let x = 0; x < info.width; x++)
        if (data[y * info.width + x]! >= 112) black(x + left, y + top);
  }
  return { black, place, bitmap: () => pixels.toString("base64") };
}

export async function labelRaster(name: string, barcode: string, price: number) {
  const invalid = () => new BadRequestError("Use a shorter printable Code 128 barcode for 50 × 38 mm labels.");
  if (!/^[ -~]{1,40}$/.test(barcode) || barcode !== barcode.trim()) throw invalid();
  const symbol: { encodings?: { data: string; text: string }[] } = {};
  JsBarcode(symbol, barcode, { format: "CODE128", displayValue: false, valid: ok => { if (!ok) throw invalid(); } });
  const bars = symbol.encodings?.map(e => e.data).join("");
  if (!bars || !/^[01]+$/.test(bars) || symbol.encodings?.map(e => e.text).join("") !== barcode) throw invalid();
  const scale = Math.min(3, Math.floor((392 - 24) / (bars.length + 22)));
  if (scale < 2) throw invalid();
  const image = dots(392, 296);
  image.place(await render(clean(name), 368, 22), 12, 65);
  const left = Math.floor((392 - bars.length * scale) / 2);
  for (let x = 0; x < bars.length * scale; x++) {
    if (bars[Math.floor(x / scale)] === "1")
      for (let y = 84; y < 194; y++) image.black(left + x, y);
  }
  image.place(await render(barcode, 368, 21), 204, 32);
  image.place(await render(price.toFixed(2), 368, 26), 247, 36);
  return image.bitmap();
}

export async function receiptRaster(r: Awaited<ReturnType<typeof getSaleReceipt>>, copy: boolean) {
  const lines = [
    clean(r.business.name) || "ezPos", copy ? "CASH RECEIPT COPY" : "CASH RECEIPT",
    clean(r.invoiceNumber), new Date(r.saleDate).toISOString(), "--------------------------------",
  ];
  for (const item of r.items) {
    const unit = item.enteredUnitAbbreviation ?? item.unitName ?? "pc";
    lines.push(clean(item.productName) + (item.variantName ? " · " + clean(item.variantName) : ""),
      (item.enteredQuantity ?? item.quantity) + " " + clean(unit) + "   " + item.lineTotal.toFixed(2));
  }
  lines.push("--------------------------------", "Discount  " + r.discount.toFixed(2), "VAT  " + r.vat.toFixed(2));
  for (const charge of r.charges) lines.push(clean(charge.label) + "  " + charge.amount.toFixed(2));
  if (r.deliveryFee != null) lines.push("Delivery  " + r.deliveryFee.toFixed(2));
  const cash = r.payments[0]!;
  lines.push("Total  " + clean(r.business.currency ?? "") + " " + r.finalTotal.toFixed(2),
    "Cash  " + (cash.tendered ?? cash.amount).toFixed(2), "Change  " + r.change.toFixed(2));
  const text = lines.join("\n");
  if (text.length > 1800 || lines.length > 34)
    throw new BadRequestError("Long receipt. Use Android printing.");
  const raster = await render(text, 552, 23);
  const image = dots(576, Math.min(1000, raster.info.height + 24));
  image.place(raster, 12, 976, false);
  return image.bitmap();
}

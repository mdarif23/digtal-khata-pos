import type { SaleReceiptData } from "./types/receipt.types";

// 72 printable mm at 203 dpi on 80 mm stock. Rasterize text in the browser
// so Unicode names and currency glyphs do not depend on a printer codepage.
export async function receiptBitmap(receipt: SaleReceiptData, shop: string, footer: string) {
  const canvas = document.createElement("canvas");
  canvas.width = 576;
  canvas.height = 1000;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot render this receipt.");
  await document.fonts.ready;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "black";
  let y = 8;
  const graphemes = typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  const line = (text: string, amount?: number, bold = false) => {
    ctx.font = (bold ? "bold 28px" : "24px") + " 'Segoe UI', sans-serif";
    const value = amount === undefined ? "" : Number(amount).toFixed(2);
    const width = 548 - (value ? ctx.measureText(value).width + 24 : 0);
    if (width < 120) throw new Error("Amount too wide for the thermal printer.");
    const row = (s: string, last: boolean) => {
      y += 36;
      if (y > 980) throw new Error("Receipt too long for the bridge. Choose browser / USB printing in Hardware settings and print a copy.");
      ctx.fillText(s, 12, y, width);
      if (last && value) ctx.fillText(value, 564 - ctx.measureText(value).width, y);
    };
    let part = "";
    // A line break before a Bangla vowel sign changes what the customer sees.
    const normalized = text.replace(/\s+/g, " ");
    for (const unit of graphemes?.segment(normalized) ?? normalized) {
      const c = typeof unit === "string" ? unit : unit.segment;
      if (ctx.measureText(part + c).width > width) {
        row(part, false);
        part = "";
      }
      part += c;
    }
    row(part, true);
  };
  line(shop, undefined, true);
  line(receipt.invoiceNumber);
  line(new Date(receipt.saleDate).toLocaleString());
  if (receipt.cashierName) line("Cashier " + receipt.cashierName);
  for (const item of receipt.items) {
    line([item.productName, item.variantName].filter(Boolean).join(" · "));
    line("  " + (item.enteredQuantity ?? item.quantity) + " × " +
      Number(item.enteredUnitPrice ?? item.unitPrice).toFixed(2), item.lineTotal);
  }
  line("Subtotal", receipt.subtotal);
  if (receipt.discount) line("Discount", -receipt.discount);
  if (receipt.vat) line("VAT", receipt.vat);
  if (receipt.deliveryFee) line("Delivery", receipt.deliveryFee);
  for (const charge of receipt.charges ?? []) line(charge.label, charge.amount);
  if (!receipt.charges?.length && receipt.chargesTotal) line("Charges", receipt.chargesTotal);
  line("Total " + (receipt.business?.currency || "BDT"), receipt.finalTotal, true);
  for (const payment of receipt.payments ?? []) line(payment.method, payment.amount);
  line("Paid", receipt.paidAmount);
  if (receipt.dueAmount) line("Due", receipt.dueAmount);
  line("Change", receipt.change);
  if (footer) line(footer);

  const height = y + 12;
  const pixels = ctx.getImageData(0, 0, canvas.width, height).data;
  const packed = new Uint8Array(72 * height);
  for (let i = 0; i < pixels.length / 4; i++) {
    if (pixels[i * 4]! < 160) packed[i >> 3] = packed[i >> 3]! | (128 >> (i % 8));
  }
  let binary = "";
  for (let offset = 0; offset < packed.length; offset += 8192) {
    binary += String.fromCharCode(...packed.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

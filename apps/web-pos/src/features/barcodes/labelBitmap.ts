import JsBarcode from "jsbarcode";
import QRCode from "qrcode";
import { FORMAT_TO_JS_BARCODE } from "./barcodeRenderer.js";
import { isBarcodeFormat } from "./barcodeFormats.js";
import { labelNameLines } from "./labelRenderer.js";
import type { LabelConfig, LabelItem } from "./labelTemplates.js";

// 50 × 38 mm at 200 dpi. Round down to a whole number of bytes per row.
// The bridge performs any printer-specific inversion for the selected queue.
const WIDTH = 392;
const HEIGHT = 296;
const dots = (mm: number) => Math.round(mm * 200 / 25.4);
const fontDots = (pt: number) => Math.round(pt * 200 / 72);

function drawSymbol(
  ctx: CanvasRenderingContext2D, item: LabelItem, config: LabelConfig,
  top: number, height: number, availableWidth: number,
) {
  const format = item.barcodeFormat ?? "code128";
  const code = item.barcode;
  if (!isBarcodeFormat(format) || !code.trim() || code.length > 100 || /[\x00-\x1f\x7f]/.test(code)) {
    throw new Error("Select a valid barcode before printing.");
  }
  if (format === "qr") {
    const { modules } = QRCode.create(code, { errorCorrectionLevel: "M" });
    const scale = Math.floor(Math.min(height, availableWidth) / (modules.size + 8));
    if (scale < 2) throw new Error("Increase the barcode height for this QR code.");
    const x = Math.floor((WIDTH - modules.size * scale) / 2);
    const y = top + Math.floor((height - modules.size * scale) / 2);
    for (let row = 0; row < modules.size; row++) {
      for (let col = 0; col < modules.size; col++) {
        if (modules.get(row, col)) ctx.fillRect(x + col * scale, y + row * scale, scale, scale);
      }
    }
    return;
  }

  // Encode the actual modules before fitting them. Stretching SVGs to a
  // thermal driver's default page can drop narrow bars or crop quiet zones.
  const symbol: { encodings?: { data: string; text?: string }[] } = {};
  const encoder = FORMAT_TO_JS_BARCODE[format];
  if (!encoder) throw new Error("Unsupported barcode format.");
  JsBarcode(symbol, code, {
    format: encoder, flat: true, displayValue: false,
    valid: ok => { if (!ok) throw new Error("Invalid barcode for the selected format."); },
  });
  const bars = symbol.encodings?.map(part => part.data).join("");
  if (!bars || !/^[01]+$/.test(bars) || symbol.encodings?.map(part => part.text).join("") !== code) {
    throw new Error("The encoder changed the barcode. Check its format and check digit.");
  }
  const scale = Math.min(
    3,
    Math.floor((availableWidth - 2 * dots(config.quietZoneMm)) / bars.length),
    Math.floor(availableWidth / (bars.length + 22)),
  );
  if (scale < 2) throw new Error("Barcode too wide for a 50 × 38 mm label. Use a shorter code or larger label.");
  const x = Math.floor((WIDTH - bars.length * scale) / 2);
  for (let i = 0; i < bars.length; i++) {
    if (bars[i] === "1") ctx.fillRect(x + i * scale, top, scale, height);
  }
}

export async function labelBitmap(
  item: LabelItem, config: LabelConfig, shopName: string, logoDataUrl?: string,
): Promise<string> {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Label drawing is unavailable in this browser.");
  const padding = dots(config.paddingMm);
  const width = WIDTH - 2 * padding;
  const barHeight = dots(config.barcodeHeightMm);
  const nameSize = fontDots(config.nameFontSizePt);
  const priceSize = fontDots(config.priceFontSizePt);
  const names = labelNameLines(item, config);
  if (config.includeShopName && shopName) names.unshift(shopName);
  const footer = [];
  if (config.includeBatchNumber && item.batchNumber) footer.push("Batch: " + item.batchNumber);
  if (config.includeExpiryDate && item.expiryDate) footer.push("Exp: " + item.expiryDate);
  const logo = config.includeLogo && logoDataUrl ? new Image() : null;
  const logoHeight = logo ? 32 : 0;
  const codeSize = 18;
  const used = logoHeight + (names.length + footer.length) * (nameSize + 4) +
    barHeight + codeSize + 8 + (config.includePrice ? priceSize + 6 : 0);
  const space = HEIGHT - 2 * padding - used;
  if (!Number.isFinite(space + config.quietZoneMm) || padding < 0 || config.quietZoneMm < 0 ||
      nameSize < 1 || priceSize < 1 || barHeight < dots(8) || space < 0) {
    throw new Error("Check the label settings. Use at least 8 mm for the barcode and reduce fields or font sizes to fit.");
  }

  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.fillStyle = "#000";
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  let y = padding + Math.floor(space / 4);
  const line = (text: string, size: number, bold = false) => {
    ctx.font = (bold ? "bold " : "") + size + 'px Arial, "Noto Sans Bengali", sans-serif';
    ctx.fillText(text, WIDTH / 2, y + Math.floor(size / 2), width);
    y += size + 4;
  };

  if (logo && logoDataUrl) {
    logo.crossOrigin = "anonymous";
    logo.src = logoDataUrl;
    await logo.decode();
    const factor = Math.min(width / logo.naturalWidth, (logoHeight - 4) / logo.naturalHeight);
    const logoWidth = logo.naturalWidth * factor;
    ctx.drawImage(logo, (WIDTH - logoWidth) / 2, y, logoWidth, logo.naturalHeight * factor);
    y += logoHeight;
  }
  for (const name of names) line(name, nameSize);
  y += Math.floor(space / 4);
  drawSymbol(ctx, item, config, y, barHeight, width);
  y += barHeight + 4;
  line(item.barcode, codeSize);
  y += Math.floor(space / 4);
  if (config.includePrice) line("৳ " + item.sellingPrice.toFixed(2), priceSize, true);
  for (const name of footer) line(name, nameSize);

  const pixels = ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
  const packed = new Uint8Array(WIDTH * HEIGHT / 8);
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    const offset = 4 * i;
    if (pixels[offset]! + 2 * pixels[offset + 1]! + pixels[offset + 2]! < 4 * 160) {
      packed[i >> 3] = packed[i >> 3]! | (0x80 >> (i % 8));
    }
  }
  return btoa(String.fromCharCode(...packed));
}

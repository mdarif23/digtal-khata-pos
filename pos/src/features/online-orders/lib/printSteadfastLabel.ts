import { renderBarcodeSvg } from "@/features/barcodes/public/render-svg";
import { formatCurrency } from "@/lib/format";
import type { OrderDetail, OrderShipment } from "../types/onlineOrders.types";

type Recipient = Pick<OrderDetail, "invoiceNumber" | "shippingName" | "shippingPhone" | "shippingAddress" | "shippingArea" | "shippingCity">;

function escapeHtml(value: string | null | undefined) {
  return (value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function buildSteadfastLabel(order: Recipient, shipment: OrderShipment) {
  if (shipment.courierProvider !== "steadfast" || shipment.courierBookingState !== "booked"
    || !shipment.courierInvoice || shipment.courierCodAmount == null) {
    throw new Error("A confirmed Steadfast booking is required.");
  }
  const trackingCode = shipment.trackingNumber;
  const barcode = trackingCode && /^[A-Za-z0-9_-]{1,120}$/.test(trackingCode)
    ? renderBarcodeSvg(trackingCode, "code128", { width: 2, height: 65, margin: 20, displayValue: false })
    : "";
  const address = [order.shippingAddress, order.shippingArea, order.shippingCity].filter(Boolean).join(", ");
  const phone = order.shippingPhone?.replace(/[\s()-]/g, "").replace(/^(?:\+?88)(?=01)/, "");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <title>Steadfast label · ${escapeHtml(order.invoiceNumber)}</title>
    <style>
      @page { size: 4in 6in; margin: 0.18in; }
      * { box-sizing: border-box; }
      body { margin: 0; font: 12pt/1.3 Arial, sans-serif; color: #000; }
      main { width: 100%; max-width: 3.64in; border: 1pt solid #000; overflow-wrap: anywhere; }
      section, header { padding: 10pt; border-bottom: 1pt solid #000; break-inside: avoid; }
      section:last-child { border: 0; }
      h1, p { margin: 0; }
      h1 { font-size: 22pt; }
      .meta { font-size: 10pt; margin-top: 2pt; }
      .tag { display: block; font-size: 9pt; font-weight: bold; text-transform: uppercase; margin-bottom: 3pt; }
      .name, .cod { font-size: 16pt; font-weight: bold; }
      .phone { margin-top: 4pt; font-weight: bold; }
      .tracking { text-align: center; font: 11pt monospace; font-weight: bold; }
      .tracking svg { display: block; max-width: 100%; height: auto; margin: 0 auto 4pt; }
    </style></head><body><main>
      <header><h1>Steadfast</h1><p class="meta">Order ${escapeHtml(order.invoiceNumber)}</p></header>
      <section><span class="tag">Deliver to</span><p class="name">${escapeHtml(order.shippingName)}</p>
        <p>${escapeHtml(address)}</p><p class="phone">${escapeHtml(phone)}</p></section>
      <section><span class="tag">Cash on delivery</span><p class="cod">${escapeHtml(formatCurrency(shipment.courierCodAmount))}</p></section>
      ${trackingCode ? `<section class="tracking">${barcode}<span class="tag">Tracking code</span>${escapeHtml(trackingCode)}</section>` : ""}
      <section><p class="meta">Merchant invoice <strong>${escapeHtml(shipment.courierInvoice)}</strong></p>
        ${shipment.courierConsignmentId ? `<p class="meta">Consignment <strong>${escapeHtml(shipment.courierConsignmentId)}</strong></p>` : ""}</section>
    </main></body></html>`;
}

export async function printSteadfastLabel(order: Recipient, shipment: OrderShipment) {
  const html = buildSteadfastLabel(order, shipment);
  const frame = document.createElement("iframe");
  frame.title = "Steadfast shipping label";
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;";
  frame.srcdoc = html;
  await new Promise<void>((resolve, reject) => {
    frame.onerror = () => {
      frame.remove();
      reject(new Error("The print document could not be loaded."));
    };
    frame.onload = () => {
      try {
        const printWindow = frame.contentWindow;
        if (!printWindow) throw new Error("The print window could not be opened.");
        printWindow.addEventListener("afterprint", () => frame.remove(), { once: true });
        printWindow.focus();
        printWindow.print();
        resolve();
      } catch (error) {
        frame.remove();
        reject(error);
      }
    };
    document.body.append(frame);
  });
}

import type { TransferDetail, TransferItem, TransferPickManifest } from "./stockTransfers.api";

type DocumentRow = { label: string; text: string };
export type TransferDocument = { id: string; title: string; rows: DocumentRow[] };

export function transferDocumentDate(transfer: TransferDetail, value: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short", timeZone: transfer.timezone,
  }).format(new Date(value));
}

function itemLabel(item: TransferItem | undefined, id: number) {
  if (!item) return `Item ${id}`;
  return [item.variantName ?? item.productName ?? `Item ${id}`, item.sku && `SKU ${item.sku}`,
    item.barcode && `Barcode ${item.barcode}`].filter(Boolean).join(" · ");
}

export function getTransferDocuments(transfer: TransferDetail): TransferDocument[] {
  const items = new Map(transfer.items.map((item) => [item.id, item]));
  const label = (id: number) => itemLabel(items.get(id), id);
  const date = (value: string) => transferDocumentDate(transfer, value);
  const user = (id: number | null) => id === null ? "Unavailable" : `User #${id}`;
  const requested = transfer.items.map((item) => ({ label: label(item.id),
    text: `${item.quantity} base units requested${item.requestedUnits?.length ? ` (entered as ${item.requestedUnits.map((unit) => `${unit.quantity} ${unit.unit}`).join(", ")})` : ""}` }));
  const evidence = [
    ...(transfer.createdAt ? [{ label: "Created", text: `${date(transfer.createdAt)} · ${user(transfer.createdByUserId)}` }] : []),
    ...(transfer.authorizedAt ? [{ label: "Last approval", text: `${date(transfer.authorizedAt)} · ${user(transfer.authorizedBy)}` }] : []),
    ...(transfer.notes ? [{ label: "Notes", text: transfer.notes }] : []),
  ];
  const inventory = transfer.items.map((item) => ({ label: label(item.id),
    text: `Requested ${item.quantity} · Dispatched ${item.quantityShipped} · Accepted ${item.quantityReceived} · Currently reserved ${item.quantityReserved}` }));
  const documents: TransferDocument[] = [
    { id: "request", title: "Transfer request", rows: [...evidence.filter((row) => row.label !== "Last approval"), ...requested] },
    { id: "order", title: "Stock transfer order", rows: [...evidence, ...inventory] },
  ];

  function addPick(pick: TransferPickManifest, id: string, reference: string) {
    const lines = pick.items.flatMap((line) => [
      { label: label(line.itemId), text: `${line.quantity} base units picked` },
      ...(line.batches ?? []).flatMap((batch) => [
        { label: batch.number ? `Batch ${batch.number}` : `Batch #${batch.id}`,
          text: `${batch.quantity} base units${batch.expiresOn ? ` · Expiry ${batch.expiresOn}` : ""}` },
        ...batch.serials.map((serial) => ({ label: "Serial", text: serial })),
      ]),
    ]);
    const picked = { label: "Picked", text: `${date(pick.pickedAt)} · ${user(pick.pickedBy)}` };
    documents.push(
      { id: `pick-${id}`, title: `Picking list · ${reference}`, rows: [picked, ...lines] },
      { id: `pack-${id}`, title: `Packing list · ${reference}`, rows: [picked,
        ...(pick.packageReference ? [{ label: "Package reference", text: pick.packageReference }] : []),
        ...(pick.packages !== undefined ? [{ label: "Packages", text: String(pick.packages) }] : []),
        ...(pick.shipmentWeight !== undefined ? [{ label: "Weight", text: `${pick.shipmentWeight} kg` }] : []),
        ...(pick.notes ? [{ label: "Packing notes", text: pick.notes }] : []), ...lines] },
    );
  }
  if (transfer.pendingPick) addPick(transfer.pendingPick, "pending", "Current pick");
  for (const shipment of transfer.shipments) {
    const reference = `Shipment #${shipment.id}`;
    if (shipment.pickManifest) addPick(shipment.pickManifest, String(shipment.id), reference);
    documents.push({ id: `dispatch-${shipment.id}`, title: `Dispatch note · ${reference}`, rows: [
      { label: "Dispatched", text: `${date(shipment.shippedAt)} · ${user(shipment.shippedBy)}` },
      ...(shipment.expectedDate ? [{ label: "Expected arrival", text: shipment.expectedDate }] : []),
      ...shipment.lines.flatMap((line) => [
        { label: label(line.itemId), text: `${line.quantity} base units dispatched` },
        ...line.batches.flatMap((batch) => [
          { label: batch.number ? `Batch ${batch.number}` : "Batch", text: `${batch.quantity} base units${batch.expiresOn ? ` · Expiry ${batch.expiresOn}` : ""}` },
          ...batch.serials.map((serial) => ({ label: "Serial", text: serial })),
        ]),
      ]),
    ] });
  }
  for (const receipt of transfer.receipts ?? []) {
    documents.push({ id: `receipt-${receipt.id}`, title: `Goods receiving note · Receipt #${receipt.id}`, rows: [
      { label: "Received", text: `${date(receipt.receivedAt)} · ${user(receipt.receivedBy)}` },
      ...receipt.lines.flatMap((line) => [
        { label: label(line.itemId), text: [
          ...(line.shipmentId ? [`Shipment #${line.shipmentId}`] : []),
          `Accepted ${line.received}`, `Damaged ${line.damaged}`, `Missing ${line.missing}`, `Returned ${line.returned}`,
          ...(line.quarantined ? [`Quarantined ${line.quarantined}`] : []), ...(line.reason ? [line.reason] : []),
        ].join(" · ") },
        ...(line.receivedSerials ?? []).map((serial) => ({ label: "Accepted serial", text: serial })),
        ...(line.dispositionSerials ?? []).map((serial) => ({ label: "Disposition serial", text: serial })),
      ]),
    ] });
  }
  if (transfer.exceptions.length || transfer.discrepancies?.length) {
    documents.push({ id: "discrepancies", title: "Transfer discrepancy report", rows: [
      ...transfer.exceptions.map((exception) => ({ label: label(exception.itemId), text: [
        `${exception.quantity} ${exception.kind}`, exception.reason, exception.resolution
          ? `${exception.resolutionKind?.replaceAll("_", " ") ?? "Resolved"} · ${exception.resolution}` : "Open",
      ].join(" · ") })),
      ...(!transfer.exceptions.length ? (transfer.discrepancies ?? []).map((row) => ({ label: label(row.itemId),
        text: `Dispatched ${row.shippedQty} · Accepted ${row.receivedQty} · Difference ${row.difference}${row.reason ? ` · ${row.reason}` : ""}` })) : []),
    ] });
  }
  if (transfer.receivedAt) documents.push({ id: "completion", title: "Transfer completion statement", rows: [
    { label: "Completed", text: date(transfer.receivedAt) },
    { label: "Unresolved exceptions", text: String(transfer.exceptions.filter((record) => !record.resolvedAt).length) },
    ...inventory,
  ] });
  return documents;
}

function documentHeader(transfer: TransferDetail, document: TransferDocument) {
  return [transfer.businessName, document.title, transfer.transferNumber, `${transfer.fromLocationName} → ${transfer.toLocationName}`];
}

export function transferPdfFilename(transfer: TransferDetail, document: TransferDocument) {
  return `${transfer.transferNumber.replace(/[^A-Za-z0-9_-]/g, "-")}-${document.id}.pdf`;
}

// The browser shapes localized text in the canvas, including Bengali. The same
// document data also has a selectable, browser-native print layout.
export async function makeTransferPdf(transfer: TransferDetail, document: TransferDocument) {
  const { jsPDF } = await import("jspdf");
  await window.document.fonts.ready;
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
  const canvas = window.document.createElement("canvas");
  canvas.width = 1240;
  canvas.height = 1754;
  const surface = canvas.getContext("2d");
  if (!surface) throw new Error("A PDF drawing surface is unavailable.");
  const ctx = surface;
  const margin = 88;
  const width = canvas.width - margin * 2;
  const bottom = canvas.height - 124;
  const family = 'Arial, "Nirmala UI", "Noto Sans Bengali", sans-serif';
  let y = margin;
  let page = 1;

  function finish() {
    ctx.fillStyle = "#475569";
    ctx.font = `23px ${family}`;
    ctx.fillText(`${transfer.transferNumber}  /  Page ${page}`, margin, canvas.height - 60);
    pdf.addImage(canvas, "PNG", 0, 0, 210, 297, undefined, "FAST");
  }
  function start() {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    y = margin;
    for (const [index, text] of documentHeader(transfer, document).entries()) {
      if (text) draw(text, index === 1 ? 42 : 26, index < 2);
    }
    y += 18;
    ctx.fillStyle = "#cbd5e1";
    ctx.fillRect(margin, y, width, 2);
    y += 40;
  }
  function draw(text: string, size: number, bold: boolean) {
    const font = `${bold ? "bold " : ""}${size}px ${family}`;
    ctx.font = font;
    const lineHeight = Math.ceil(size * 1.45);
    for (const paragraph of text.split("\n")) {
      let line = "";
      function flush() {
        if (y + lineHeight > bottom) {
          finish();
          pdf.addPage();
          page++;
          start();
          ctx.font = font;
        }
        ctx.fillStyle = bold ? "#0f172a" : "#334155";
        ctx.fillText(line.trimEnd(), margin, y + size);
        y += lineHeight;
        line = "";
      }
      for (const token of paragraph.match(/\S+\s*|\s+/gu) ?? []) {
        if (line && ctx.measureText(line + token).width > width) flush();
        if (ctx.measureText(token).width <= width) line += token;
        else for (const character of token) {
          if (ctx.measureText(line + character).width > width) flush();
          line += character;
        }
      }
      if (line) flush();
    }
  }
  start();
  for (const row of document.rows) {
    if (y + 105 > bottom) {
      finish();
      pdf.addPage();
      page++;
      start();
    }
    draw(row.label, 26, true);
    draw(row.text, 26, false);
    y += 18;
  }
  finish();
  pdf.setProperties({ title: `${document.title} · ${transfer.transferNumber}`, author: transfer.businessName });
  return pdf.output("blob");
}

export function printTransferDocument(transfer: TransferDetail, document: TransferDocument) {
  const printWindow = window.open("", "_blank");
  if (!printWindow) throw new Error("Allow pop-ups to open the print preview.");
  printWindow.opener = null;
  const target = printWindow.document;
  target.title = `${document.title} · ${transfer.transferNumber}`;
  const style = target.createElement("style");
  style.textContent = `@page{size:A4;margin:16mm}body{margin:16mm;font:11pt Arial,"Nirmala UI",sans-serif;color:#0f172a}
    @media print{body{margin:0}}h1{font-size:19pt}p{margin:.3em 0;white-space:pre-wrap;overflow-wrap:anywhere}
    section{break-inside:avoid;margin:.85em 0}header{border-bottom:1px solid #94a3b8;padding-bottom:10px;margin-bottom:14px}`;
  target.head.append(style);
  const header = target.createElement("header");
  for (const [index, text] of documentHeader(transfer, document).entries()) {
    const node = target.createElement(index === 1 ? "h1" : "p");
    node.textContent = text;
    header.append(node);
  }
  target.body.append(header);
  for (const row of document.rows) {
    const section = target.createElement("section");
    const label = target.createElement("strong");
    label.textContent = row.label;
    const value = target.createElement("p");
    value.textContent = row.text;
    section.append(label, value);
    target.body.append(section);
  }
  printWindow.focus();
  printWindow.print();
}

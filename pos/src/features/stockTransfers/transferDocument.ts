import type { TransferDetail, TransferPickManifest } from "./stockTransfers.api";

function csvField(value: string | number | null | undefined) {
  const text = String(value ?? "");
  const literal = typeof value === "string" && /^[\s]*[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${literal.replaceAll('"', '""')}"`;
}

export function downloadPackingList(transfer: TransferDetail, pick: TransferPickManifest) {
  const rows: (string | number | null | undefined)[][] = [
    ["Transfer", "Source", "Destination", "Picked at", "Package reference", "Packages", "Weight (kg)", "Packing notes",
      "Product", "SKU", "Batch", "Expiry", "Quantity", "Serials"],
  ];
  const byId = new Map(transfer.items.map((item) => [item.id, item]));
  for (const line of pick.items) {
    const item = byId.get(line.itemId);
    for (const batch of line.batches ?? []) rows.push([
      transfer.transferNumber, transfer.fromLocationName, transfer.toLocationName, pick.pickedAt, pick.packageReference,
      pick.packages, pick.shipmentWeight, pick.notes, item?.variantName ?? item?.productName, item?.sku,
      batch.number ?? batch.id, batch.expiresOn, batch.quantity, batch.serials.join(" | "),
    ]);
  }
  const csv = rows.map((row) => row.map(csvField).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${transfer.transferNumber}-packing-list.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

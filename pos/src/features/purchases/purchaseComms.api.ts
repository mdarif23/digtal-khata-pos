import axios from "../../api/axios.js";

// Purchase order communication API client (Phase P1: document
// preview/print/download). Both endpoints return RAW documents (not the
// JSON envelope), so the axios instance carries the auth/tenancy headers
// and the callers handle the payload directly.

/**
 * The PO document HTML exactly as the server renders it — the same bytes
 * the PDF engine receives, so preview, print and download cannot drift.
 */
export async function getPurchaseDocumentHtmlApi(
  purchaseId: number,
): Promise<string> {
  const { data } = await axios.get<string>(
    `/purchases/${purchaseId}/document`,
    { responseType: "text" },
  );
  return typeof data === "string" ? data : String(data);
}

/**
 * Downloads the server-generated PDF (headless Chromium) as a file named
 * after the PO number.
 */
export async function downloadPurchaseDocumentPdfApi(
  purchaseId: number,
  purchaseOrderNumber: string,
): Promise<void> {
  const { data } = await axios.get<Blob>(
    `/purchases/${purchaseId}/document.pdf`,
    { responseType: "blob" },
  );
  const url = URL.createObjectURL(data);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${purchaseOrderNumber}.pdf`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

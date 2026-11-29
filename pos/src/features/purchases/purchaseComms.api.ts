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

// ---- Phase P2: WhatsApp Click-to-Chat --------------------------------------
// Evidence-based states only: prepared → opened → confirmed. The recipient
// is resolved SERVER-SIDE from the supplier record; the client sends only
// the reviewed message text and which stored number to use.

export interface WhatsAppDraft {
  canSend: boolean;
  reason: string | null;
  purchaseOrderNumber: string;
  supplierName: string | null;
  /** Normalized international digits (no +) of the number that will be used. */
  recipientPhone: string | null;
  recipientSource: "whatsapp_number" | "phone" | null;
  /** The other stored number (normalized) when it differs. */
  alternativePhone: string | null;
  message: string;
  itemCount: number;
  totalAmount: number;
  expectedDeliveryDate: string | null;
}

export interface PreparedWhatsAppCommunication {
  id: number;
  status: string;
  recipientPhone: string;
  waMeUrl: string;
  purchaseRevision: number;
}

export async function getWhatsAppDraftApi(
  purchaseId: number,
): Promise<WhatsAppDraft> {
  const { data } = await axios.get(
    `/purchases/${purchaseId}/communications/whatsapp-draft`,
  );
  return data.data as WhatsAppDraft;
}

export async function prepareWhatsAppApi(
  purchaseId: number,
  input: { message: string; useWhatsAppNumber?: boolean },
): Promise<PreparedWhatsAppCommunication> {
  const { data } = await axios.post(
    `/purchases/${purchaseId}/communications/whatsapp-prepared`,
    input,
  );
  return data.data as PreparedWhatsAppCommunication;
}

export async function markWhatsAppOpenedApi(
  purchaseId: number,
  communicationId: number,
): Promise<void> {
  await axios.patch(
    `/purchases/${purchaseId}/communications/${communicationId}/status`,
    { status: "opened" },
  );
}

export async function confirmWhatsAppSentApi(
  purchaseId: number,
  communicationId: number,
): Promise<void> {
  await axios.post(
    `/purchases/${purchaseId}/communications/${communicationId}/confirm-sent`,
    {},
  );
}

export interface PurchaseCommunication {
  id: number;
  channel: "whatsapp" | "email" | "pdf_download" | "print";
  status: string;
  recipient: string | null;
  subject: string | null;
  messageSnapshot: string | null;
  errorMessage: string | null;
  providerMessageId: string | null;
  purchaseRevision: number;
  createdAt: string;
  sentAt: string | null;
  actorName: string | null;
}

export async function getPurchaseCommunicationsApi(
  purchaseId: number,
  limit = 20,
): Promise<{ communications: PurchaseCommunication[]; total: number }> {
  const { data } = await axios.get(`/purchases/${purchaseId}/communications`, {
    params: { limit },
  });
  return data.data as { communications: PurchaseCommunication[]; total: number };
}

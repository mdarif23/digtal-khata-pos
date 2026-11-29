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
  /** Shown before resending (revision confirmation). */
  purchaseRevision: number;
  /** True when the business's saved default message produced this draft. */
  usesCustomTemplate: boolean;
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
  offset = 0,
): Promise<{ communications: PurchaseCommunication[]; total: number }> {
  const { data } = await axios.get(`/purchases/${purchaseId}/communications`, {
    params: { limit, offset },
  });
  return data.data as { communications: PurchaseCommunication[]; total: number };
}

// ---- Phase P3: email with PDF attachment ------------------------------------
// The PDF attached server-side is the SAME document preview/print serve.
// The recipient IS user-editable here (suppliers may hand over another
// address), validated by the backend.

export interface EmailDraft {
  canSend: boolean;
  reason: string | null;
  purchaseOrderNumber: string;
  supplierName: string | null;
  /** Supplier's stored email — null when the user must type one. */
  to: string | null;
  subject: string;
  message: string;
  attachmentFilename: string;
  itemCount: number;
  /** Shown before resending (revision confirmation). */
  purchaseRevision: number;
  /** True when the business's saved default message produced this draft. */
  usesCustomTemplate: boolean;
}

export interface SentPurchaseEmail {
  id: number;
  status: "sent" | "failed";
  to: string;
  subject: string;
  provider: string;
  providerMessageId: string | null;
  errorMessage: string | null;
  attachmentFilename: string;
  /** True when the platform console provider dry-ran the message (dev). */
  dryRun: boolean;
}

export async function getEmailDraftApi(purchaseId: number): Promise<EmailDraft> {
  const { data } = await axios.get(
    `/purchases/${purchaseId}/communications/email-draft`,
  );
  return data.data as EmailDraft;
}

export async function sendPurchaseEmailApi(
  purchaseId: number,
  input: { to: string; subject: string; message: string; confirmDuplicate?: boolean },
): Promise<SentPurchaseEmail> {
  const { data } = await axios.post(
    `/purchases/${purchaseId}/communications/email`,
    input,
  );
  return data.data as SentPurchaseEmail;
}

export async function retryPurchaseEmailApi(
  purchaseId: number,
  communicationId: number,
  input: { confirmDuplicate?: boolean } = {},
): Promise<SentPurchaseEmail> {
  const { data } = await axios.post(
    `/purchases/${purchaseId}/communications/${communicationId}/retry`,
    input,
  );
  return data.data as SentPurchaseEmail;
}

// ---- Phase P5: manual supplier response -------------------------------------
// A response is a SEPARATE status concept from the purchase lifecycle:
// recording one never touches receiving, stock, or payments.

export type SupplierResponseStatus =
  | "awaiting_response"
  | "accepted"
  | "rejected"
  | "changes_requested"
  | "partially_accepted";

export interface RecordedSupplierResponse {
  id: number;
  purchaseId: number;
  responseStatus: Exclude<SupplierResponseStatus, "awaiting_response">;
  notes: string | null;
  respondedAt: string | null;
  createdAt: string;
}

export interface SupplierResponseRow extends RecordedSupplierResponse {
  actorName: string | null;
}

export async function recordSupplierResponseApi(
  purchaseId: number,
  input: {
    responseStatus: Exclude<SupplierResponseStatus, "awaiting_response">;
    notes?: string;
    respondedAt?: string;
  },
): Promise<RecordedSupplierResponse> {
  const { data } = await axios.post(
    `/purchases/${purchaseId}/supplier-response`,
    input,
  );
  return data.data as RecordedSupplierResponse;
}

// ---- Phase P5 follow-up: the business's default PO message ------------------
// Bangla-first built-ins live on the server; a business-saved template
// (comm_templates key `purchase_order`, one per channel) overrides them.

export async function savePoTemplateApi(
  channel: "whatsapp" | "email",
  body: string,
): Promise<void> {
  await axios.put("/purchases/communication-templates", { channel, body });
}

export async function resetPoTemplateApi(channel: "whatsapp" | "email"): Promise<void> {
  await axios.delete(`/purchases/communication-templates/${channel}`);
}

export async function getSupplierResponsesApi(
  purchaseId: number,
  limit = 20,
  offset = 0,
): Promise<{ responses: SupplierResponseRow[]; total: number }> {
  const { data } = await axios.get(
    `/purchases/${purchaseId}/supplier-responses`,
    { params: { limit, offset } },
  );
  return data.data as { responses: SupplierResponseRow[]; total: number };
}

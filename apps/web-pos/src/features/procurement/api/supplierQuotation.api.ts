import api from "@/api/axios";

const requests = "/procurement/quotation-requests";
const quotation = (id: number) => `/procurement/supplier-quotations/${id}`;

export type RfqItem = { variantId: number; label: string; baseUnit: string; quantity: number };
export type RfqRow = { id: number; title: string; currency: string; createdAt: string };
export type SupplierChoice = { id: number; name: string };
export type Tier = { minimumQuantity: number; unitPrice: number };
type QuotedLine = {
  variantId: number; quantity: number; uomConversionId: number | null;
  unitPrice: number; discount: number; tax: number; recoverableTax: number; tiers: Tier[];
};
export type QuotedTerms = {
  reference: string; quotedOn: string; validThrough: string; expectedDeliveryDate: string | null;
  paymentTerms: string | null; documentUrl: string | null; notes: string | null;
  orderDiscount: number; orderTax: number; recoverableOrderTax: number; shipping: number;
  items: (QuotedLine & { label: string; unitName: string; baseQuantity: number; appliedUnitPrice: number })[];
};
export type RevisionInput = Omit<QuotedTerms, "items"> & { version: number; items: QuotedLine[] };
export type Offer = {
  id: number; supplierId: number; supplierName: string; version: number;
  status: "draft" | "requested" | "received" | "under_review" | "accepted" | "rejected" | "expired" | "converted";
  draftPreparedAt: string | null; purchaseId: number | null; terms: QuotedTerms | null;
  summary: { payable: number; estimatedLandedCost: number; recoverableTax: number; basketMatches: boolean } | null;
  scorecard: { capturedOn: string; score: { score: number | null; confidence: string; coverage: number } | null } | null;
  comparable: boolean; canRevise: boolean;
};
export type RfqDetail = {
  request: RfqRow & { items: RfqItem[]; notes: string | null };
  today: string; offers: Offer[]; comparison: number[]; currencyChanged: boolean;
};
type History = {
  versions: { version: number; createdAt: string; terms: QuotedTerms }[];
  messages: { id: number; createdAt: string; channel: string; status: string; recipient: string; message: string }[];
};

async function get<T>(path: string, params?: object): Promise<T> {
  return (await api.get<{ data: T }>(path, { params })).data.data;
}

async function post<T>(path: string, body: object): Promise<T> {
  return (await api.post<{ data: T }>(path, body)).data.data;
}

export const quotationApi = {
  list: (before?: number) => get<RfqRow[]>(requests, { before }),
  suppliers: (search: string) => get<SupplierChoice[]>(`${requests}/suppliers`, { search }),
  detail: (id: number) => get<RfqDetail>(`${requests}/${id}`),
  create: (input: { title: string; notes: string | null; supplierIds: number[]; items: { variantId: number; quantity: number }[] }) =>
    post<RfqRow>(requests, input),
  history: (id: number, before?: number) => get<History>(`${quotation(id)}/history`, { before }),
  revise: (id: number, input: RevisionInput) => post(`${quotation(id)}/revisions`, input),
  decide: (id: number, version: number, decision: "under_review" | "accepted" | "rejected") =>
    post(`${quotation(id)}/decision`, { version, decision }),
  prepare: (id: number, version: number) => post<{ version: number; terms: QuotedTerms; total: number }>(
    `${quotation(id)}/purchase-draft`, { version }),
  approve: (id: number, version: number) => post<{ purchase: { id: number; purchaseOrderNumber: string } }>(
    `${quotation(id)}/purchase-draft/approve`, { version, approve: true }),
  contact: (id: number, channel: "email" | "whatsapp", resend: boolean) =>
    post<{ id: number; status: string; url?: string }>(`${quotation(id)}/communications`, { channel, resend }),
  confirm: (id: number, messageId: number) => post(`${quotation(id)}/communications/${messageId}/confirm`, {}),
  async download(id: number) {
    const { data } = await api.get<Blob>(`${quotation(id)}/request.pdf`, { responseType: "blob" });
    const url = URL.createObjectURL(data);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `quotation-request-${id}.pdf`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};

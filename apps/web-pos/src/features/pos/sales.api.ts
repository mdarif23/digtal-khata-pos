import axios from "../../api/axios.js";
import type { CreateSalePayload } from "@/features/pos/schemas/cart.schema.js";
import type {
  SalesStoreType,
  CreateSaleResponse,
  SaleRefundRequest,
  SaleRefundResult,
} from "@/features/pos/types/sales.types.js";
import type { SaleReceiptData } from "./types/receipt.types.js";

export async function getInvoicePage(params: Record<string, string | number>, signal: AbortSignal) {
  const { data } = await axios.get<{ items: SalesStoreType[]; hasMore: boolean }>("/sold_products", { params, signal });
  return data;
}

export async function getSalesApi(): Promise<SalesStoreType[]> {
  const { data } = await axios.get<SalesStoreType[]>("/sold_products");
  return data;
}

export async function getSaleReceiptApi(saleId: number): Promise<SaleReceiptData> {
  const { data } = await axios.get<SaleReceiptData>(`/sales/${saleId}/receipt`);
  return data;
}

export async function createSaleApi(data: CreateSalePayload) {
  return await axios.post<CreateSaleResponse>("/sales", data);
}

export async function createSingleReturnApi(
  item: SalesStoreType,
  options: SaleRefundRequest,
) {
  return await axios.post<SaleRefundResult>(`/sold_products/refund/${item.saleItemsId}`, options);
}

export async function createFullReturnApi(
  id: number,
  options: SaleRefundRequest,
) {
  return await axios.post<SaleRefundResult>(`/sold_products/refunds_all/${id}`, options);
}

/** P3 Phase 3 (E1-003): void a completed sale (sales.void; 409 on guards,
 * 403 when approval_required.sale_cancel demands a token). */
export const voidSaleApi = async (id: number, reason: string, approvalToken?: string) => {
  return await axios.post(`/sales/${id}/cancel`, {
    reason,
    ...(approvalToken ? { approvalToken } : {}),
  });
}

// --- exchanges (Module 5) ---------------------------------------------------

export interface ExchangePayload {
  websiteExchangeId?: string;
  returns: { saleItemId: number }[];
  replacements: {
    variantId: number;
    quantity: number;
    discount?: { type: "percentage" | "fixed"; value: number } | null;
  }[];
  additionalPayments?: {
    method: "cash" | "bangla_qr" | "card";
    amount: number;
    reference?: string | null;
    tendered?: number | null;
  }[];
  refundMethod?: "cash" | "original_payment";
  reason:
    | "customer_request"
    | "wrong_item"
    | "damaged"
    | "quality_issue"
    | "other";
  notes?: string;
  disposition: "restock" | "inspection" | "damaged";
  idempotencyKey?: string;
  approvalToken?: string;
  discountApprovalToken?: string;
  discountApprovalReason?: string;
}

export interface ExchangeResponse {
  sale: { id: number; invoiceNumber: string };
  refundId: number;
  refundTotal: number;
  replacementTotal: number;
  difference: number;
  receipt: SaleReceiptData;
  providerPayout: { paid: boolean; status: string; reason?: string } | null;
}

export async function createExchangeApi(saleId: number, payload: ExchangePayload) {
  const res = await axios.post<{ data: ExchangeResponse }>(
    `/sales/${saleId}/exchange`,
    payload,
  );
  return res.data.data;
}

// --- electronic payment intents (due collection via QR / card) --------------

export interface PaymentIntentResponse {
  intentId: number;
  saleId: number;
  status: string;
  amount: number;
  provider: string;
  gatewayUrl: string | null;
  replayed: boolean;
}

export async function createPaymentIntentApi(
  saleId: number,
  payload: {
    provider: "mock" | "sslcommerz";
    method: "bangla_qr" | "card";
    amount: number;
    idempotencyKey: string;
    redirectUrls: { success: string; fail: string; cancel: string };
  },
): Promise<PaymentIntentResponse> {
  const res = await axios.post<{ data: PaymentIntentResponse }>(
    `/sales/${saleId}/payment-intents`,
    payload,
  );
  return res.data.data;
}

export async function recoverPaymentIntentApi(saleId:number):Promise<PaymentIntentResponse|null> {
  const res=await axios.post<{data:PaymentIntentResponse|null}>(`/sales/${saleId}/payment-intents/recover`,{});
  return res.data.data;
}

export async function verifyPaymentIntentApi(
  intentId: number,
  valId: string,
): Promise<{ verified: boolean; alreadyCaptured: boolean; reason?: string }> {
  const res = await axios.post<{
    success: boolean;
    data: { verified: boolean; alreadyCaptured: boolean; reason?: string };
  }>(`/sales/payment-intents/${intentId}/verify`, { valId });
  return res.data.data;
}

export async function verifyPaymentIntentByTranApi(
  tranId: string,
  valId: string,
): Promise<{ verified: boolean; alreadyCaptured: boolean; reason?: string }> {
  const res = await axios.post<{
    success: boolean;
    data: { verified: boolean; alreadyCaptured: boolean; reason?: string };
  }>(`/sales/payment-intents/verify`, { tranId, valId });
  return res.data.data;
}

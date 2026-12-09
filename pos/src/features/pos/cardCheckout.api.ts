import axios from "@/api/axios.js";
import type { CreateSalePayload } from "./schemas/cart.schema.js";
import type { SaleReceiptData } from "./types/receipt.types.js";

export interface CardCheckout {
  checkoutId: string;
  transactionId: string;
  paymentMethod: "card" | "bangla_qr";
  amount: number;
  status: "pending" | "failed" | "cancelled" | "review" | "completed" | "refunded";
  gatewayUrl: string | null;
  qrPayload: string | null;
  holdExpired: boolean;
  holdExpiresAt: string | null;
  receipt: SaleReceiptData | null;
}

export async function getCardCheckoutAvailability() {
  const { data } = await axios.get<{ enabled: boolean; banglaQr: boolean }>("/sales/card-checkout");
  return data;
}

export async function startCardCheckout(payload: CreateSalePayload) {
  const { data } = await axios.post<CardCheckout>("/sales/card-checkout", payload);
  return data;
}

export async function refreshCardCheckout(checkoutId: string) {
  const { data } = await axios.post<CardCheckout>(`/sales/card-checkout/${encodeURIComponent(checkoutId)}/status`);
  return data;
}

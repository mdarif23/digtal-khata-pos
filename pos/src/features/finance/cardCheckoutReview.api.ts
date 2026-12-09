import axios from "@/api/axios.js";

const path = "/finance/card-checkout-reviews";
export type ReviewView = "open" | "resolved";

export interface CardCheckoutReview {
  checkoutId: string;
  transactionId: string;
  paymentMethod: "card" | "bangla_qr";
  providerInvoiceId: string | null;
  providerReference: string | null;
  providerAmount: number | null;
  amount: number;
  location: string | null;
  status: "review" | "completed" | "refunded";
  reason: string | null;
  createdAt: string;
  verifiedAt: string | null;
  reviewedAt: string | null;
  refundReference: string | null;
  refundNote: string | null;
  saleId: number | null;
}

export async function getCardCheckoutReviews(view: ReviewView, page: number) {
  const { data } = await axios.get<{ rows: CardCheckoutReview[]; hasNext: boolean }>(path, {
    params: { view, page },
  });
  return data;
}

export async function retryCardCheckout(checkoutId: string) {
  const { data } = await axios.post<Pick<CardCheckoutReview, "status" | "reason" | "saleId">>(
    `${path}/${encodeURIComponent(checkoutId)}/retry`,
  );
  return data;
}

export async function recordExternalCardRefund(checkoutId: string, reference: string, note: string) {
  await axios.post(`${path}/${encodeURIComponent(checkoutId)}/external-refund`, { reference, note });
}

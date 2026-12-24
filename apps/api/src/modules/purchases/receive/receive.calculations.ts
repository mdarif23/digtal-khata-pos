import { BadRequestError } from "../../../utils/handleError.js";
import { roundMoney } from "../../../utils/roundMoney.js";

// Pure purchase math shared by the receive flow and due-management supplier
// payments. Callers supply the price adjustments from inventory batches.

export type PurchaseStatus = "received" | "partially_received";
export type PaymentStatus = "paid" | "unpaid" | "partial";

type StatusItems = {
  quantity: number;
  receivedQuantity: number;
  cancelledQuantity?: number;
};

export function calculatePurchaseStatus(
  allPurchaseItems: StatusItems[],
): PurchaseStatus {
  // Outstanding = ordered − received − cancelled. A line is complete when
  // nothing is outstanding: received units plus short-receiving
  // cancellations cover the order. Cancelled units never mark a purchase
  // complete prematurely — they ARE the resolution.
  const allItemsFullyReceived =
    allPurchaseItems.length > 0 &&
    allPurchaseItems.every(
      (item) =>
        item.receivedQuantity + Number(item.cancelledQuantity ?? 0) >=
        item.quantity,
    );

  return allItemsFullyReceived ? "received" : "partially_received";
}

export function calculatePayments({
  paidAmount,
  paymentAmount,
  totalAmount,
  receivedAmount,
  cancelledAmount = 0,
  /** Invoice value credited back by purchase returns (audit FIN-8). */
  returnedAmount = 0,
}: {
  paidAmount: number;
  paymentAmount: number;
  totalAmount: number;
  receivedAmount: number;
  /** Invoice value written off by short-receiving cancellations (Phase 3). */
  cancelledAmount?: number;
  /** Invoice value credited back by purchase returns (audit FIN-8). */
  returnedAmount?: number;
}): {
  updatedPaidAmount: number;
  receivedAmount: number;
  updatedDueAmount: number;
  newPaymentAmount: number;
  paymentLimit: number;
} {
  const currentPaidAmount = Number(paidAmount ?? 0);
  const newPaymentAmount = Number(paymentAmount ?? 0);
  // The effective invoice total nets out cancelled quantities — a payable
  // reduction must survive subsequent payments.
  const effectiveTotal = Math.max(
    0,
    totalAmount - Math.max(0, cancelledAmount) - Math.max(0, returnedAmount),
  );

  // You can only pay for goods that have actually been received, and never
  // beyond the (cancellation-adjusted) invoice total. Rounded to the 2-dp
  // money grid: float subtraction (345.66 − 25.32 = 320.33999999999996)
  // must not reject a legitimate full-balance payment of ৳320.34.
  const paymentLimit = roundMoney(
    Math.max(
      0,
      Math.min(
        receivedAmount - currentPaidAmount,
        effectiveTotal - currentPaidAmount,
      ),
    ),
  );

  if (newPaymentAmount < 0) {
    throw new BadRequestError("Payment amount cannot be negative.");
  }

  if (newPaymentAmount > paymentLimit) {
    throw new BadRequestError(
      `Payment cannot be greater than the available received balance (${paymentLimit.toFixed(2)}).`,
    );
  }

  const updatedPaidAmount = roundMoney(currentPaidAmount + newPaymentAmount);

  const updatedDueAmount = roundMoney(
    Math.max(0, effectiveTotal - updatedPaidAmount),
  );

  return {
    updatedPaidAmount,
    receivedAmount,
    updatedDueAmount,
    newPaymentAmount,
    paymentLimit,
  };
}

export function calculatePaymentStatus(
  updatedPaidAmount: number,
  dueAmount: number,
): PaymentStatus {
  if (updatedPaidAmount <= 0) {
    return "unpaid";
  }
  // Due-authoritative (same convention as the cancel/return flows): a
  // fully-settled invoice is "paid" no matter which flow brought the due
  // to zero — comparing paid against the RAW total marked a returned
  // purchase with due=0 as "partial" forever.
  return roundMoney(dueAmount) <= 0 ? "paid" : "partial";
}

type InvoiceLine = StatusItems & {
  unitCost: number;
  originalTotal?: number;
  receiptCostAdjustment?: number;
  /** Line-level discount money (order value nets it, like the cancellation amortization). */
  discount?: number | null;
  /** Line-level tax money (order value includes it, like the cancellation amortization). */
  tax?: number | null;
};

/** Apply line charges by received quantity and order charges by received value. */
export function invoiceAdjustedReceivedAmount({
  lineItems,
  orderDiscount = 0,
  orderTax = 0,
  shippingCost = 0,
}: {
  lineItems: InvoiceLine[];
  orderDiscount?: number;
  orderTax?: number;
  shippingCost?: number;
}): number {
  let receivedLineInvoiceValue = 0;
  let orderedLineInvoiceValue = 0;
  let receivedUnits = 0;
  let orderedUnits = 0;
  for (const item of lineItems) {
    const orderedQty = Number(item.quantity ?? 0);
    const unitCost = Number(item.unitCost ?? 0);
    const lineDiscount = Number(item.discount ?? 0);
    const lineTax = Number(item.tax ?? 0);
    if (orderedQty <= 0) continue;
    const costAdjustment = Number(item.receiptCostAdjustment ?? 0);
    const receivedQty = Math.min(
      Number(item.receivedQuantity ?? 0),
      Math.max(0, orderedQty - Number(item.cancelledQuantity ?? 0)),
    );
    const receivedShare = receivedQty / orderedQty;
    orderedUnits += orderedQty;
    receivedUnits += receivedQty;
    const originalTotal = item.originalTotal ?? roundMoney(orderedQty * unitCost + lineTax - lineDiscount);
    orderedLineInvoiceValue += originalTotal + costAdjustment;
    receivedLineInvoiceValue += originalTotal * receivedShare + costAdjustment;
  }

  const orderCharges =
    Number(orderTax ?? 0) + Number(shippingCost ?? 0) - Number(orderDiscount ?? 0);
  const receivedFraction = orderedLineInvoiceValue > 0
    ? receivedLineInvoiceValue / orderedLineInvoiceValue
    : receivedUnits / (orderedUnits || 1);
  const chargeShare = Math.min(1, Math.max(0, receivedFraction)) * orderCharges;
  return roundMoney(Math.max(0, receivedLineInvoiceValue + chargeShare));
}

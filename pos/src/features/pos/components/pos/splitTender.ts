import type { PaymentSchemaType } from "../../schemas/cart.schema.js";
import { money, type TenderBalances } from "./paymentHelpers.js";

type Method = PaymentSchemaType["method"];

export function needsSplitReference(method: Method) {
  return method === "bangla_qr" || method === "card" || method === "gift_card";
}

// A change of method keeps the allocation, never a previous reference or tendered cash.
export function splitRow(method: Method, amount?: number): PaymentSchemaType {
  return { method, amount, ...(needsSplitReference(method) ? { reference: "" } : {}) };
}

export function splitTenderState(
  payments: readonly PaymentSchemaType[],
  finalTotal: number,
  customerId: number | null,
  creditPaused: boolean,
  tender: Pick<TenderBalances, "creditLimit" | "creditAvailable">,
) {
  const allocated = money(payments.reduce((sum, row) => sum + money(row?.amount), 0));
  const remaining = money(finalTotal - allocated);
  const dueAmount = money(payments
    .filter(row => row.method === "due")
    .reduce((sum, row) => sum + money(row.amount), 0));
  // Warning only. The server enforces the customer's credit limit.
  const creditShort = dueAmount > 0 && tender.creditLimit != null &&
    tender.creditAvailable != null && dueAmount > tender.creditAvailable + 0.005;

  const used = new Set(payments.map(row => row.method));
  function canSelect(method: Method, current?: Method) {
    if (creditPaused && method === "due") return false;
    if (customerId == null && (method === "due" || method === "store_credit" || method === "loyalty_points"))
      return false;
    return method === current || !used.has(method);
  }

  function fillAmount(index: number) {
    return Math.max(0, money(money(payments[index]?.amount) + remaining));
  }

  return { remaining, dueAmount, creditShort, canSelect, fillAmount };
}

import { amountToMicros, microsToAmount, MICROS_PER_CENT, quantityToMillis } from "../landed-cost/landed-cost.money.js";
import { factorToMicros, MICROS } from "../uom/uom.money.js";
import type { QuotationTerms, QuotedItem, RequestedItem } from "../../db/schema/supplierQuotations.js";
import { BadRequestError } from "../../utils/handleError.js";

export function getQuotedBaseQuantity(quantity: number, factor: number) {
  const numerator = quantityToMillis(quantity) * factorToMicros(factor);
  if (numerator % MICROS !== 0n || numerator / MICROS > 999999999999n) {
    throw new BadRequestError("This quantity does not convert to a supported base quantity.");
  }
  return Number(numerator / MICROS) / 1000;
}

export function quoteLinePayable(item: QuotedItem) {
  const gross = quantityToMillis(item.quantity) * amountToMicros(item.appliedUnitPrice) / 1000n;
  const discount = amountToMicros(item.discount);
  if (discount > gross) throw new BadRequestError("Line discount cannot exceed the line merchandise amount.");
  const net = gross - discount + amountToMicros(item.tax);
  return ((net + MICROS_PER_CENT / 2n) / MICROS_PER_CENT) * MICROS_PER_CENT;
}

export function summarizeQuote(terms: QuotationTerms, requested: RequestedItem[]) {
  let subtotal = 0n;
  let recoverable = amountToMicros(terms.recoverableOrderTax);
  for (const item of terms.items) {
    subtotal += quoteLinePayable(item);
    recoverable += amountToMicros(item.recoverableTax);
  }
  const discount = amountToMicros(terms.orderDiscount);
  if (discount > subtotal) throw new BadRequestError("Order discount cannot exceed the items subtotal.");
  const payable = subtotal - discount + amountToMicros(terms.orderTax) + amountToMicros(terms.shipping);
  if (payable > amountToMicros(99999999.99) || subtotal > amountToMicros(99999999.99)) {
    throw new BadRequestError("The quotation exceeds the supported purchase amount.");
  }
  if (recoverable > payable) throw new BadRequestError("Recoverable tax cannot exceed the payable amount.");
  const basketMatches = terms.items.length === requested.length && requested.every((line) =>
    terms.items.some((item) => item.variantId === line.variantId && item.baseQuantity === line.quantity));
  return {
    payable: microsToAmount(payable),
    estimatedLandedCost: microsToAmount(payable - recoverable),
    recoverableTax: microsToAmount(recoverable),
    basketMatches,
  };
}

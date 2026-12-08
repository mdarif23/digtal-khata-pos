import { z } from "zod";
import { BadRequestError } from "../../utils/handleError.js";
import { poishaToMoneyString, toPoisha } from "../../utils/money.js";
import type { ParsedSheet } from "../productImport/fileParser.service.js";
import { readMappedReportRows, serializePayoutReport } from "./sslcommerzNativeSettlement.js";
import { STEADFAST_OFFSET_HEADERS, STEADFAST_PAYOUT_HEADERS, STEADFAST_RETURN_FEE_HEADER } from "./sslcommerzSettlementCsv.js";

const column = z.string().min(1).max(160);
export const steadfastNativeMapping = z.strictObject({
  payout: column.optional(),
  consignment: column,
  invoice: column,
  gross: column,
  fee: column.optional(),
  deliveryFee: column.optional(),
  codFee: column.optional(),
  otherFee: column.optional(),
  returnFee: column.optional(),
  net: column.optional(),
  currency: column.optional(),
  priorPayout: column.optional(),
  balanceOffset: column.optional(),
});
export const steadfastPayoutReference = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,119}$/);
type Mapping = z.infer<typeof steadfastNativeMapping>;

const aliases: Record<keyof Mapping, string[]> = {
  payout: ["payout", "payout id", "payment id", "pay id", "payout reference", "payment reference", "payout no", "payment no"],
  consignment: ["consignment", "consignment id", "consignment no", "consignment number", "parcel id"],
  invoice: ["invoice", "invoice id", "invoice no", "invoice number", "merchant invoice", "merchant invoice no"],
  gross: ["cod", "cod amount", "gross cod", "gross cod amount", "collected cod", "collected amount", "cash collected"],
  fee: ["total fee", "total fees", "total charge", "total charges", "total courier fees", "courier fees", "total deductions", "fee"],
  deliveryFee: ["delivery charge", "delivery fee", "delivery cost", "shipping charge"],
  codFee: ["cod charge", "cod fee", "cash handling charge", "cash handling fee", "collection charge"],
  otherFee: ["other fees", "other charges", "additional charges", "additional fees"],
  returnFee: ["return fee", "return charge", "return cost", "return delivery charge"],
  net: ["net cod", "net amount", "net payout", "net payable", "paid amount", "payable amount", "net remittance"],
  currency: ["currency", "currency code"],
  priorPayout: ["prior payout reference", "prior payout", "original payout reference"],
  balanceOffset: ["balance offset", "prior balance applied", "balance offset amount"],
};

function normalizedHeader(header: string) {
  return header.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ")
    .trim().replace(/ (bdt|tk|taka)$/, "");
}

export function suggestSteadfastPayoutMapping(headers: string[]): Partial<Mapping> {
  const names = headers.map((header) => ({ header, normalized: normalizedHeader(header) }));
  const suggested: Partial<Mapping> = {};
  for (const key of Object.keys(aliases) as (keyof Mapping)[]) {
    const matches = names.filter(({ normalized }) => aliases[key].includes(normalized));
    if (matches.length === 1) suggested[key] = matches[0]!.header;
  }
  if (suggested.fee) {
    delete suggested.deliveryFee;
    delete suggested.codFee;
    delete suggested.otherFee;
  }
  return suggested;
}

function reportedPoisha(raw: string, row: number, description: string, allowNegative = false) {
  const value = raw.replace(/^(BDT|TK\.?|৳)\s*|\s*(BDT|TK\.?|৳)$/gi, "").trim();
  const valid = /^-?(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{1,2})?$/.test(value);
  const poisha = valid ? toPoisha(Number(value.replaceAll(",", ""))) : NaN;
  if (!Number.isSafeInteger(poisha) || Math.abs(poisha) > 9_999_999_999 || (!allowNegative && poisha < 0)) {
    throw new BadRequestError(`Report row ${row} has an invalid ${description}. Use a BDT amount with up to two decimals.`);
  }
  return poisha;
}

export function normalizeSteadfastPayout(sheet: ParsedSheet, mapping: Mapping, payoutReference?: string, lastRow?: number) {
  if (Boolean(mapping.payout) === Boolean(payoutReference)) {
    throw new BadRequestError("Map a payout reference column or enter the payout reference for the whole report.");
  }
  const components = [mapping.deliveryFee, mapping.codFee, mapping.otherFee].filter((name): name is string => name !== undefined);
  if (Boolean(mapping.priorPayout) !== Boolean(mapping.balanceOffset)) {
    throw new BadRequestError("Map both the prior payout reference and the balance applied.");
  }
  if (mapping.fee && components.length) throw new BadRequestError("Map the total courier fees or individual fee columns.");
  if (!mapping.fee && !components.length && !mapping.net && !mapping.returnFee) {
    throw new BadRequestError("Map the reported courier fees or the net COD per consignment.");
  }
  const columns = Object.values(mapping).filter((name): name is string => name !== undefined);
  const lines = readMappedReportRows(sheet, columns, lastRow).map(({ row, value }) => {
    const payout = mapping.payout ? value(mapping.payout) : payoutReference!;
    const currency = mapping.currency ? value(mapping.currency).toUpperCase() : "BDT";
    const returnFee = mapping.returnFee ? reportedPoisha(value(mapping.returnFee) || "0", row, "return fee") : 0;
    if (!["BDT", "TK", "TK.", "TAKA", "৳"].includes(currency)) throw new BadRequestError(`Report row ${row} must use BDT.`);
    if (mapping.priorPayout && mapping.balanceOffset) {
      const prior = value(mapping.priorPayout);
      const offset = value(mapping.balanceOffset);
      if (prior || (offset && reportedPoisha(offset, row, "balance applied") > 0)) {
        const amount = reportedPoisha(offset, row, "balance applied");
        const feeColumns = mapping.fee ? [mapping.fee] : components;
        if (returnFee > 0 || feeColumns.some((name) => reportedPoisha(value(name) || "0", row, "courier fee") !== 0)
          || (mapping.net && value(mapping.net) && reportedPoisha(value(mapping.net), row, "net COD", true) !== -amount)) {
          throw new BadRequestError(`Report row ${row} mixes a prior balance with other charges.`);
        }
        return [payout, value(mapping.consignment), value(mapping.invoice),
          poishaToMoneyString(reportedPoisha(value(mapping.gross) || "0", row, "gross COD")), "0", "BDT", prior, poishaToMoneyString(amount),
          ...(mapping.returnFee ? ["0"] : [])];
      }
    }
    const gross = reportedPoisha(value(mapping.gross) || (returnFee > 0 ? "0" : ""), row, "gross COD");
    const net = mapping.net ? reportedPoisha(value(mapping.net), row, "net COD", true) : null;
    const fees = mapping.fee ? reportedPoisha(value(mapping.fee), row, "courier fee") - returnFee
      : components.length ? components.reduce((sum, column) => sum + reportedPoisha(value(column) || "0", row, "courier fee"), 0)
        : net === null ? 0 : gross - net - returnFee;
    if (fees < 0 || (net !== null && gross - fees - returnFee !== net)) {
      throw new BadRequestError(`Report row ${row} has inconsistent gross COD, fees, and net COD.`);
    }
    return [
      payout,
      value(mapping.consignment), value(mapping.invoice),
      poishaToMoneyString(gross), poishaToMoneyString(fees), "BDT",
      ...(mapping.priorPayout ? ["", ""] : []),
      ...(mapping.returnFee ? [poishaToMoneyString(returnFee)] : []),
    ];
  });
  return serializePayoutReport([
    ...STEADFAST_PAYOUT_HEADERS,
    ...(mapping.priorPayout ? STEADFAST_OFFSET_HEADERS : []),
    ...(mapping.returnFee ? [STEADFAST_RETURN_FEE_HEADER] : []),
  ], lines);
}

import { z } from "zod";
import { SSL_SETTLEMENT_KINDS, type SettlementLineKind } from "../../db/schema/sslcommerzPayouts.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { safeCsvCell } from "../../utils/csv.js";
import { poishaToMoneyString } from "../../utils/money.js";
import { FileParseError, parseCsv } from "../productImport/fileParser.service.js";

export const MAX_SETTLEMENT_CSV_CHARS = 60_000;
const MAX_ROWS = 500;
const BASE_SETTLEMENT_HEADERS = ["payout_reference", "type", "reference", "gross_bdt", "fee_bdt", "currency"] as const;
export const SETTLEMENT_HEADERS = [...BASE_SETTLEMENT_HEADERS, "related_reference"] as const;
export const DEPOSIT_HEADERS = ["payout_reference", "deposit_reference", "amount_bdt", "deposit_date", "currency"] as const;
export const STEADFAST_PAYOUT_HEADERS = ["payout_reference", "consignment_id", "merchant_invoice", "cod_bdt", "fee_bdt", "currency"] as const;
export const STEADFAST_OFFSET_HEADERS = ["prior_payout_reference", "balance_offset_bdt"] as const;
export const STEADFAST_RETURN_FEE_HEADER = "return_fee_bdt";
export const STEADFAST_REFUND_CONFIRMATION_HEADERS = [
  "payout_id", "line_id", "refund_id", "consignment_id", "bank_account_id", "amount_bdt", "bank_reference",
] as const;
const REFUND_REJECTION_HEADERS = ["source_record", "rejection_status", "rejection_reason", "source_batch_id"] as const;
export const bankTransferReference = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9 ._/-]+$/);
export const normalizeBankTransferReference = (value: string) => value.replace(/\s+/g, " ").toUpperCase();

export interface SettlementEntry {
  payoutReference: string;
  kind: SettlementLineKind;
  reference: string;
  grossPoisha: number;
  feePoisha: number;
  relatedReference?: string;
}

export interface MerchantDeposit {
  payoutReference: string;
  depositReference: string;
  depositPoisha: number;
  depositDate: string;
}

function readRows<K extends string>(csv: string, required: readonly K[], maxChars = MAX_SETTLEMENT_CSV_CHARS, optional: readonly K[] = [], maxRows = MAX_ROWS) {
  if (csv.length > maxChars) throw new BadRequestError("The file exceeds the CSV size limit.");
  let matrix: string[][];
  try {
    matrix = parseCsv(csv, true);
  } catch (error) {
    if (error instanceof FileParseError) throw new BadRequestError(error.message);
    throw error;
  }
  const header = matrix[0]?.map((cell) => cell.trim().toLowerCase()) ?? [];
  const accepted = [...required, ...optional.filter((name) => header.includes(name))];
  if (header.length !== accepted.length || accepted.some((name) => !header.includes(name))) {
    throw new BadRequestError(`Use the template with these columns: ${required.join(", ")}.`);
  }
  const rows = matrix.slice(1).map((cells, index) => ({ cells: cells.map((cell) => cell.trim()), row: index + 2 }))
    .filter(({ cells }) => cells.some(Boolean));
  if (!rows.length || rows.length > maxRows) throw new BadRequestError(`The CSV must contain 1 to ${maxRows} data rows.`);
  return rows.map(({ cells, row }) => {
    if (cells.length !== accepted.length) throw new BadRequestError(`CSV record ${row} has the wrong number of fields.`);
    return { row, fields: Object.fromEntries(accepted.map((name) => [name, cells[header.indexOf(name)]!])) as Record<K, string> };
  });
}

function reference(value: string, name: string, row: number) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,119}$/.test(value)) {
    throw new BadRequestError(`CSV record ${row} has an invalid ${name}. Keep references as text.`);
  }
  return value;
}

function poisha(value: string, name: string, row: number) {
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(value)) {
    throw new BadRequestError(`CSV record ${row} has an invalid ${name}. Use a nonnegative BDT amount with up to two decimals.`);
  }
  const [whole = "0", fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export function parseSteadfastRefundConfirmations(csv: string, expectedBatchId?: number) {
  const records = readRows(csv, STEADFAST_REFUND_CONFIRMATION_HEADERS, MAX_SETTLEMENT_CSV_CHARS, REFUND_REJECTION_HEADERS, 25).map(({ row, fields }) => {
    const id = (name: "payout_id" | "line_id" | "refund_id" | "bank_account_id" | "source_batch_id" | "source_record") => {
      const value = fields[name];
      if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2_147_483_647) {
        throw new BadRequestError(`CSV record ${row} has an invalid ${name}.`);
      }
      return Number(value);
    };
    const payoutId = id("payout_id");
    const lineId = id("line_id");
    const refundId = id("refund_id");
    const bankAccountId = id("bank_account_id");
    const consignment = fields.consignment_id;
    if (!/^[1-9]\d{0,38}$/.test(consignment)) throw new BadRequestError(`CSV record ${row} needs a Steadfast consignment ID.`);
    const amountPoisha = poisha(fields.amount_bdt, "transfer amount", row);
    if (!amountPoisha) throw new BadRequestError(`CSV record ${row} needs a positive transfer amount.`);
    // Restore the spreadsheet guard emitted for references beginning with a hyphen.
    const parsedReference = bankTransferReference.safeParse(fields.bank_reference.replace(/^'(?=-)/, ""));
    if (!parsedReference.success) throw new BadRequestError(`CSV record ${row} has an invalid bank transfer reference.`);
    const bankReference = normalizeBankTransferReference(parsedReference.data);
    const sourceBatchId = fields.source_batch_id ? id("source_batch_id") : expectedBatchId;
    const source = sourceBatchId === undefined ? undefined : { batchId: sourceBatchId, row: id("source_record") };
    return { row, payoutId, lineId, refundId, consignment, bankAccountId, amountPoisha, bankReference, source };
  });
  // Files are limited to 25 records. Flag every occurrence of a duplicate for review.
  return records.map((record) => {
    const others = records.filter(({ row }) => row !== record.row);
    const duplicate = others.some(({ lineId, refundId }) => lineId === record.lineId || refundId === record.refundId)
      ? "This refund appears more than once in the CSV."
      : others.some(({ bankAccountId, bankReference }) => bankAccountId === record.bankAccountId && bankReference === record.bankReference)
        ? "This transfer reference appears more than once for the same bank account in the CSV."
        : null;
    return { ...record, duplicate };
  });
}

export type RefundConfirmationRecord = ReturnType<typeof parseSteadfastRefundConfirmations>[number];

export function exportSteadfastRefundConfirmationRejections(
  results: (Omit<RefundConfirmationRecord, "duplicate" | "bankAccountId"> & {
    bankAccountId: number | null; status: string; message?: string;
  })[],
) {
  const rows = results.filter(({ status }) => status === "mismatch" || status === "duplicate" || status === "rejected");
  if (!rows.length) return null;
  const linked = rows.some(({ source }) => source !== undefined);
  const header = [...STEADFAST_REFUND_CONFIRMATION_HEADERS, ...REFUND_REJECTION_HEADERS.filter((name) => linked || name !== "source_batch_id")].join(",");
  const records = rows.map((record) => [
    record.payoutId, record.lineId, record.refundId, record.consignment, record.bankAccountId,
    poishaToMoneyString(record.amountPoisha), record.bankReference, record.source?.row ?? record.row, record.status, record.message,
    ...(linked ? [record.source?.batchId] : []),
  ].map(safeCsvCell).join(","));
  return [header, ...records].join("\r\n") + "\r\n";
}

export function parseSettlementCsv(csv: string, maxChars?: number): SettlementEntry[] {
  const seen = new Set<string>();
  const kinds = z.enum(SSL_SETTLEMENT_KINDS);
  return readRows(csv, BASE_SETTLEMENT_HEADERS, maxChars, ["related_reference"]).map(({ row, fields }) => {
    const parsedKind = kinds.safeParse(fields.type.toLowerCase());
    if (!parsedKind.success) throw new BadRequestError(`CSV record ${row} has an unsupported settlement type.`);
    const kind = parsedKind.data;
    if (fields.currency.toUpperCase() !== "BDT") throw new BadRequestError(`CSV record ${row} must use BDT.`);
    const payoutReference = reference(fields.payout_reference, "payout reference", row);
    const entryReference = reference(fields.reference, "entry reference", row);
    const grossPoisha = poisha(fields.gross_bdt, "gross amount", row);
    const feePoisha = poisha(fields.fee_bdt, "fee amount", row);
    const relatedName = kind === "chargeback" ? "original payment" : kind === "chargeback_reversal" ? "original chargeback"
      : kind === "balance_offset" ? "carried-forward payout" : null;
    const related = fields.related_reference?.trim();
    if (relatedName && !related) throw new BadRequestError(`CSV record ${row} requires the ${relatedName} reference.`);
    if (related && !relatedName) throw new BadRequestError(`CSV record ${row} must leave the related reference blank for this type.`);
    if (kind === "fee" ? grossPoisha !== 0 || feePoisha <= 0 : grossPoisha <= 0) {
      throw new BadRequestError(`CSV record ${row} needs a positive gross amount, or zero gross and a positive fee for a fee row.`);
    }
    const key = JSON.stringify([payoutReference, kind, entryReference]);
    if (seen.has(key)) throw new BadRequestError(`CSV record ${row} repeats an entry in the same payout.`);
    seen.add(key);
    return { payoutReference, kind, reference: entryReference, grossPoisha, feePoisha,
      ...(related && { relatedReference: reference(related, "related reference", row) }) };
  });
}

export function parseSteadfastPayoutCsv(csv: string, maxChars?: number): SettlementEntry[] {
  const consignments = new Set<string>();
  const returns = new Set<string>();
  const offsets = new Set<string>();
  return readRows(csv, STEADFAST_PAYOUT_HEADERS, maxChars, [...STEADFAST_OFFSET_HEADERS, STEADFAST_RETURN_FEE_HEADER]).flatMap<SettlementEntry>(({ row, fields }) => {
    if (fields.currency.toUpperCase() !== "BDT") throw new BadRequestError(`CSV record ${row} must use BDT.`);
    const payoutReference = reference(fields.payout_reference, "payout reference", row);
    const amount = fields.balance_offset_bdt ? poisha(fields.balance_offset_bdt, "prior balance applied", row) : 0;
    const returnFee = poisha(fields.return_fee_bdt || "0", "return fee", row);
    if (fields.prior_payout_reference || amount > 0) {
      const prior = reference(fields.prior_payout_reference ?? "", "prior payout reference", row);
      if (payoutReference === prior || amount === 0 || fields.consignment_id || fields.merchant_invoice || returnFee > 0
        || poisha(fields.cod_bdt || "0", "COD amount", row) !== 0 || poisha(fields.fee_bdt || "0", "courier fees", row) !== 0) {
        throw new BadRequestError(`CSV record ${row} needs a separate balance-offset row with a positive amount and a different prior payout reference.`);
      }
      const key = sha256OfJson([payoutReference, prior]);
      if (offsets.has(key)) throw new BadRequestError(`CSV record ${row} repeats a prior balance for this payout.`);
      offsets.add(key);
      return { payoutReference, kind: "balance_offset", reference: `SFC-OFFSET-${key}`, relatedReference: prior, grossPoisha: amount, feePoisha: 0 };
    }
    if (!/^[1-9]\d{0,38}$/.test(fields.consignment_id)) throw new BadRequestError(`CSV record ${row} needs a Steadfast consignment ID.`);
    const grossPoisha = poisha(fields.cod_bdt, "COD amount", row);
    const feePoisha = poisha(fields.fee_bdt, "courier fees", row);
    if (grossPoisha === 0 && feePoisha === 0 && returnFee === 0) throw new BadRequestError(`CSV record ${row} needs a positive COD amount or courier fee.`);
    // Booked COD, the order balance and the shipment expense are numeric(10,2).
    if (Math.max(grossPoisha, feePoisha, returnFee) > 9_999_999_999) {
      throw new BadRequestError(`CSV record ${row} exceeds the maximum courier amount per order.`);
    }
    const relatedReference = reference(fields.merchant_invoice, "merchant invoice", row);
    const entries: SettlementEntry[] = [];
    if (grossPoisha || feePoisha) {
      if (consignments.has(fields.consignment_id)) throw new BadRequestError(`CSV record ${row} repeats a consignment.`);
      consignments.add(fields.consignment_id);
      entries.push({ payoutReference, kind: grossPoisha > 0 ? "payment" : "fee",
        reference: fields.consignment_id, relatedReference, grossPoisha, feePoisha });
    }
    if (returnFee) {
      if (returns.has(fields.consignment_id)) throw new BadRequestError(`CSV record ${row} repeats a consignment return fee.`);
      returns.add(fields.consignment_id);
      entries.push({ payoutReference, kind: "return_fee", reference: fields.consignment_id, relatedReference, grossPoisha: 0, feePoisha: returnFee });
    }
    return entries;
  });
}

export function parseDepositCsv(csv: string): MerchantDeposit[] {
  const depositRefs = new Set<string>();
  return readRows(csv, DEPOSIT_HEADERS).map(({ row, fields }) => {
    if (fields.currency.toUpperCase() !== "BDT") throw new BadRequestError(`CSV record ${row} must use BDT.`);
    const payoutReference = reference(fields.payout_reference, "payout reference", row);
    const depositReference = reference(fields.deposit_reference, "deposit reference", row);
    const debit = fields.amount_bdt.startsWith("-");
    const amount = poisha(debit ? fields.amount_bdt.slice(1) : fields.amount_bdt, "bank movement amount", row);
    const depositPoisha = debit ? -amount : amount;
    const depositDate = z.iso.date().safeParse(fields.deposit_date);
    if (depositPoisha === 0 || !depositDate.success) {
      throw new BadRequestError(`CSV record ${row} needs a nonzero bank movement and a date in YYYY-MM-DD format. Use a negative amount for a debit.`);
    }
    if (depositRefs.has(depositReference)) {
      throw new BadRequestError(`CSV record ${row} repeats a bank deposit reference.`);
    }
    depositRefs.add(depositReference);
    return { payoutReference, depositReference, depositPoisha, depositDate: depositDate.data };
  });
}

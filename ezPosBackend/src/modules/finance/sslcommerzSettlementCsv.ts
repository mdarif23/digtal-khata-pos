import { z } from "zod";
import type { SettlementLineKind } from "../../db/schema/sslcommerzPayouts.js";
import { BadRequestError } from "../../utils/handleError.js";
import { FileParseError, parseCsv } from "../productImport/fileParser.service.js";

export const MAX_SETTLEMENT_CSV_CHARS = 60_000;
const MAX_ROWS = 500;
export const SETTLEMENT_HEADERS = ["payout_reference", "type", "reference", "gross_bdt", "fee_bdt", "currency"] as const;
export const DEPOSIT_HEADERS = ["payout_reference", "deposit_reference", "amount_bdt", "deposit_date", "currency"] as const;

export interface SettlementEntry {
  payoutReference: string;
  kind: SettlementLineKind;
  reference: string;
  grossPoisha: number;
  feePoisha: number;
}

export interface MerchantDeposit {
  payoutReference: string;
  depositReference: string;
  depositPoisha: number;
  depositDate: string;
}

function readRows<K extends string>(csv: string, required: readonly K[]) {
  if (csv.length > MAX_SETTLEMENT_CSV_CHARS) throw new BadRequestError("The file exceeds the 60,000-character CSV limit.");
  let matrix: string[][];
  try {
    matrix = parseCsv(csv, true);
  } catch (error) {
    if (error instanceof FileParseError) throw new BadRequestError(error.message);
    throw error;
  }
  const header = matrix[0]?.map((cell) => cell.trim().toLowerCase()) ?? [];
  if (header.length !== required.length || required.some((name) => !header.includes(name))) {
    throw new BadRequestError(`Use the template with these columns: ${required.join(", ")}.`);
  }
  const rows = matrix.slice(1).map((cells, index) => ({ cells: cells.map((cell) => cell.trim()), row: index + 2 }))
    .filter(({ cells }) => cells.some(Boolean));
  if (!rows.length || rows.length > MAX_ROWS) throw new BadRequestError(`The CSV must contain 1 to ${MAX_ROWS} data rows.`);
  return rows.map(({ cells, row }) => {
    if (cells.length !== required.length) throw new BadRequestError(`CSV record ${row} has the wrong number of fields.`);
    return { row, fields: Object.fromEntries(required.map((name) => [name, cells[header.indexOf(name)]!])) as Record<K, string> };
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

export function parseSettlementCsv(csv: string): SettlementEntry[] {
  const seen = new Set<string>();
  return readRows(csv, SETTLEMENT_HEADERS).map(({ row, fields }) => {
    const kind = fields.type.toLowerCase();
    if (kind !== "payment" && kind !== "refund" && kind !== "fee") {
      throw new BadRequestError(`CSV record ${row} must have type payment, refund, or fee.`);
    }
    if (fields.currency.toUpperCase() !== "BDT") throw new BadRequestError(`CSV record ${row} must use BDT.`);
    const payoutReference = reference(fields.payout_reference, "payout reference", row);
    const entryReference = reference(fields.reference, "entry reference", row);
    const grossPoisha = poisha(fields.gross_bdt, "gross amount", row);
    const feePoisha = poisha(fields.fee_bdt, "fee amount", row);
    if (kind === "fee" ? grossPoisha !== 0 || feePoisha <= 0 : grossPoisha <= 0) {
      throw new BadRequestError(`CSV record ${row} needs a positive gross amount for a payment or refund, or zero gross and a positive fee for a fee row.`);
    }
    const key = JSON.stringify([payoutReference, kind, entryReference]);
    if (seen.has(key)) throw new BadRequestError(`CSV record ${row} repeats an entry in the same payout.`);
    seen.add(key);
    return { payoutReference, kind, reference: entryReference, grossPoisha, feePoisha };
  });
}

export function parseDepositCsv(csv: string): MerchantDeposit[] {
  const payoutRefs = new Set<string>();
  const depositRefs = new Set<string>();
  return readRows(csv, DEPOSIT_HEADERS).map(({ row, fields }) => {
    if (fields.currency.toUpperCase() !== "BDT") throw new BadRequestError(`CSV record ${row} must use BDT.`);
    const payoutReference = reference(fields.payout_reference, "payout reference", row);
    const depositReference = reference(fields.deposit_reference, "deposit reference", row);
    const depositPoisha = poisha(fields.amount_bdt, "deposit amount", row);
    const depositDate = z.iso.date().safeParse(fields.deposit_date);
    if (depositPoisha <= 0 || !depositDate.success) {
      throw new BadRequestError(`CSV record ${row} needs a positive deposit and a date in YYYY-MM-DD format.`);
    }
    if (payoutRefs.has(payoutReference) || depositRefs.has(depositReference)) {
      throw new BadRequestError(`CSV record ${row} repeats a payout or deposit reference. Use one deposit per payout.`);
    }
    payoutRefs.add(payoutReference);
    depositRefs.add(depositReference);
    return { payoutReference, depositReference, depositPoisha, depositDate: depositDate.data };
  });
}

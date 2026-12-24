import { Readable } from "node:stream";
import JSZip from "jszip";
import { z } from "zod";
import { BadRequestError } from "../../utils/handleError.js";
import { assertUploadAcceptable, FileParseError, parseCsvUpload, parseXlsxUpload, type ParsedSheet } from "../productImport/fileParser.service.js";
import { SETTLEMENT_HEADERS } from "./sslcommerzSettlementCsv.js";

export const MAX_NATIVE_SETTLEMENT_BYTES = 1_000_000;
const MAX_WORKBOOK_UNCOMPRESSED_BYTES = 12_000_000;

const column = z.string().min(1).max(160);
export const nativeSettlementMapping = z.object({
  payout: column,
  type: column,
  reference: column,
  refundReference: column.optional(),
  chargebackReference: column.optional(),
  relatedReference: column.optional(),
  originalChargebackReference: column.optional(),
  carriedPayoutReference: column.optional(),
  gross: column,
  fee: column,
  currency: column.optional(),
});
type Mapping = z.infer<typeof nativeSettlementMapping>;

async function validateWorkbookSize(bytes: Buffer) {
  const archive = await JSZip.loadAsync(bytes);
  const files = Object.values(archive.files).filter((file) => !file.dir);
  if (files.length > 200) throw new BadRequestError("The settlement workbook has too many components.");
  let expandedBytes = 0;
  for (const file of files) {
    const stream = new Readable().wrap(file.nodeStream());
    for await (const chunk of stream) {
      expandedBytes += (chunk as Buffer).length;
      if (expandedBytes > MAX_WORKBOOK_UNCOMPRESSED_BYTES) throw new BadRequestError("The expanded settlement workbook exceeds 12 MB.");
    }
  }
}

export async function readNativeSettlement(bytes: Buffer, filename: string, headerRow: number, worksheet?: string) {
  try {
    assertUploadAcceptable({ filename, bytes, maxMb: MAX_NATIVE_SETTLEMENT_BYTES / (1024 * 1024) });
    const isWorkbook = filename.toLowerCase().endsWith(".xlsx");
    if (isWorkbook) await validateWorkbookSize(bytes);
    const sheet = isWorkbook
      ? await parseXlsxUpload(bytes, worksheet ?? null, headerRow, { maxRows: 10_000, maxColumns: 100 })
      : parseCsvUpload(bytes, headerRow, true);
    if (worksheet && sheet.worksheet !== worksheet) throw new BadRequestError("The selected worksheet is missing.");
    if (sheet.headers.length > 100 || sheet.headers.some((header) => header.length > 160)) {
      throw new BadRequestError("The settlement report must have at most 100 columns with headers up to 160 characters.");
    }
    if (sheet.duplicateHeaders.length) throw new BadRequestError("The settlement report has duplicate column headers. Check the header row.");
    return sheet;
  } catch (error) {
    if (error instanceof FileParseError) throw new BadRequestError(error.message);
    if (error instanceof BadRequestError) throw error;
    throw new BadRequestError("Unable to read the settlement file. Check the file and header row.");
  }
}

function amount(value: string, allowNegative: boolean, row: number) {
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value) || (!allowNegative && value.startsWith("-"))) {
    throw new BadRequestError(`Report row ${row} has an invalid BDT amount.`);
  }
  return value.replaceAll(",", "").replace(/^-/, "");
}

const entryTypes = new Map([
  ["payment", "payment"], ["sale", "payment"], ["capture", "payment"],
  ["refund", "refund"], ["return", "refund"], ["fee", "fee"],
  ["adjustment_debit", "adjustment_debit"], ["debit_adjustment", "adjustment_debit"],
  ["adjustment_credit", "adjustment_credit"], ["credit_adjustment", "adjustment_credit"],
  ["chargeback", "chargeback"], ["charge_back", "chargeback"],
  ["chargeback_reversal", "chargeback_reversal"], ["charge_back_reversal", "chargeback_reversal"],
  ["balance_offset", "balance_offset"], ["carry_forward_offset", "balance_offset"],
]);
const csvCell = (value: string) => `"${value.replaceAll('"', '""')}"`;

export function readMappedReportRows(sheet: ParsedSheet, columns: string[], lastRow?: number) {
  if (columns.some((name) => !sheet.headers.includes(name)) || new Set(columns).size !== columns.length) {
    throw new BadRequestError("Map each settlement field to a distinct report column.");
  }
  const records = sheet.rows.flatMap((record, index) => {
    const row = sheet.rowNumbers[index]!;
    return lastRow !== undefined && row > lastRow ? [] : [{ record, row }];
  });
  if (!records.length || records.length > 500) throw new BadRequestError("Select 1 to 500 transaction rows from the settlement report.");
  return records.map(({ record, row }) => ({
    row, value: (name: string) => typeof record[name] === "string" ? record[name].trim() : "",
  }));
}

export function serializePayoutReport(headers: readonly string[], rows: string[][]) {
  // Preserve only the mapped reconciliation fields, excluding unrelated customer details.
  return [headers.join(","), ...rows.map((row) => row.map(csvCell).join(","))].join("\n");
}

export function normalizeNativeSettlement(sheet: ParsedSheet, mapping: Mapping, lastRow?: number) {
  const columns = Object.values(mapping).filter((name): name is string => name !== undefined);
  const lines = readMappedReportRows(sheet, columns, lastRow).map(({ row, value }) => {
    const rawType = value(mapping.type).toLowerCase().replace(/[ -]+/g, "_");
    const rawGross = value(mapping.gross);
    const type = rawType === "adjustment" ? (rawGross.startsWith("-") ? "adjustment_debit" : "adjustment_credit") : entryTypes.get(rawType);
    if (!type) throw new BadRequestError(`Report row ${row} has an unsupported settlement type. Exclude report totals and non-settled events.`);
    const reference = value(type === "refund" && mapping.refundReference ? mapping.refundReference
      : type === "chargeback" && mapping.chargebackReference ? mapping.chargebackReference : mapping.reference);
    const relatedColumn = type === "chargeback" ? mapping.relatedReference
      : type === "chargeback_reversal" ? (mapping.originalChargebackReference ?? mapping.relatedReference)
        : type === "balance_offset" ? (mapping.carriedPayoutReference ?? mapping.relatedReference) : undefined;
    const gross = rawGross || (type === "fee" ? "0" : "");
    const fee = value(mapping.fee) || "0";
    const deduction = type === "refund" || type === "chargeback" || type === "adjustment_debit" || type === "balance_offset";
    return [value(mapping.payout), type, reference, amount(gross, deduction, row), amount(fee, false, row),
      mapping.currency ? value(mapping.currency) : "BDT", relatedColumn ? value(relatedColumn) : ""];
  });
  return serializePayoutReport(SETTLEMENT_HEADERS, lines);
}

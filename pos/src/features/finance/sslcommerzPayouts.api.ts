import axios from "@/api/axios.js";

export type PayoutProvider = "sslcommerz" | "steadfast";
const payoutPath = (provider: PayoutProvider) => `/finance/${provider}-payouts`;
export const payoutQueryKey = (provider: PayoutProvider) => ["finance", `${provider}-payouts`] as const;
export type PayoutImportKind = "settlement" | "deposit";
export type PayoutStatus = "awaiting_settlement" | "awaiting_deposit" | "partial_deposit" | "awaiting_debit" | "partial_debit" | "review" | "matched" | "zero_net" | "carry_forward";
export type PayoutLineStatus = "matched" | "reported_fee" | "reported_adjustment" | "missing" | "amount_mismatch" | "ambiguous" | "duplicate" | "order_not_delivered" | "already_collected" | "unverified_collection";
export type PayoutLineKind = "payment" | "refund" | "fee" | "return_fee" | "adjustment_debit" | "adjustment_credit" | "chargeback" | "chargeback_reversal" | "balance_offset";
export type NonBankApproval = { kind: "zero_net"; settlementDate: string } | { kind: "carry_forward"; settlementDate: string; reference: string };
export type CodRefundMethod = "cash" | "bank";
export const steadfastCodRefundQueueKey = ["finance", "steadfast-cod-refunds"] as const;
export const steadfastCodRefundQueuePath = "/finance/steadfast-cod-refunds";
export const mySteadfastCodRefundQueuePath = `${steadfastCodRefundQueuePath}/my-follow-ups`;
export function steadfastCodRefundLink(payoutId: number, lineId: number) {
  return `${payoutPath("steadfast")}?payoutId=${payoutId}&refundLineId=${lineId}`;
}

export type CodRefundQueueStatus = "needs_approval" | "approved" | "in_progress" | "payout_reversal_approved";
export type CodRefundFollowUpWindow = "due_today" | "overdue" | "completed";
export type CodRefundQueueFilters = { status?: CodRefundQueueStatus; minAgeDays?: number; followUp?: CodRefundFollowUpWindow };
export type CodRefundQueueRow = {
  lineId: number; saleId: number; payoutId: number; payoutReference: string;
  consignment: string; invoice: string | null; payoutPostedAt: string;
  payablePoisha: number; restoredByReversal: boolean; approvedPoisha: number | null; method: CodRefundMethod | null;
  status: CodRefundQueueStatus; outstandingSince: string; ageDays: number;
  assigneeUserId: number | null; assigneeName: string | null; nextFollowUpDate: string | null; followUpCompletedAt: string | null;
  followUpCompletedBy: string | null;
  latestRefundId?: number | null; approvedRefundId?: number | null; refundClaimedBy?: number | null;
  refundBankAccountId?: number | null; refundBankAccountName?: string | null;
};

type BatchLine = { payoutId: number; lineId: number };
type BatchAttempt = BatchLine & { refundId: number };
export type BulkCodRefundAction = "approval" | "claim" | "post";
export type BulkCodRefundRequest =
  | { action: "approval"; approval: { reason: string } & ({ method: "cash" } | { method: "bank"; bankAccountId: number });
      items: (BatchLine & { previousRefundId: number | null; expectedAmountPoisha: number })[] }
  | { action: "claim"; items: (BatchAttempt & { method: CodRefundMethod })[] }
  | { action: "post"; fundsPaid: true; items: (BatchAttempt & ({ method: "cash" } | { method: "bank"; bankReference: string }))[] };
export type BulkCodRefundResult = BatchLine & ({ success: true } | { success: false; message: string });
export type RefundConfirmationResult = BulkCodRefundResult & { row: number; consignment: string; bankReference: string };
export type RefundConfirmationPreviewRow = {
  row: number; consignment: string; bankReference: string; amountPoisha: number;
} & ({ status: "matched" } | { status: "mismatch" | "duplicate" | "already_posted"; message: string });

export async function changeSteadfastCodRefundBatch({ action, ...request }: BulkCodRefundRequest) {
  const { data } = await axios.post<{ results: BulkCodRefundResult[] }>(`${steadfastCodRefundQueuePath}/bulk/${action}`, request);
  return data.results;
}

export type CodRefundFollowUp = {
  version: number; outstanding: boolean; assigneeUserId: number | null; assigneeName: string | null; nextFollowUpDate: string | null;
  completedAt: string | null;
  notes: { id: number; authorName: string | null; note: string; createdAt: string }[];
  nextNoteCursor: number | null;
};

export type CodRefundFollowUpChange = { version: number; note?: string } & (
  | { scope: "finance"; assigneeUserId: number | null; nextFollowUpDate: string | null }
  | { scope: "assigned"; nextFollowUpDate?: string }
);

export async function listSteadfastRefundStaff() {
  const { data } = await axios.get<{ id: number; name: string }[]>(`${steadfastCodRefundQueuePath}/staff`);
  return data;
}

function steadfastRefundFollowUpPath(lineId: number, assignedOnly: boolean) {
  return assignedOnly ? `${mySteadfastCodRefundQueuePath}/${lineId}` : `${steadfastCodRefundQueuePath}/${lineId}/follow-up`;
}

export async function getSteadfastRefundFollowUp(lineId: number, beforeNoteId: number | null, assignedOnly: boolean) {
  const { data } = await axios.get<CodRefundFollowUp>(steadfastRefundFollowUpPath(lineId, assignedOnly), {
    params: { beforeNoteId },
  });
  return data;
}

export async function updateSteadfastRefundFollowUp(lineId: number, { scope, ...change }: CodRefundFollowUpChange) {
  const { data } = await axios.patch<CodRefundFollowUp>(steadfastRefundFollowUpPath(lineId, scope === "assigned"), change);
  return data;
}

export async function completeSteadfastRefundFollowUp(lineId: number, change: { version: number; note?: string }) {
  const { data } = await axios.post<CodRefundFollowUp>(`${steadfastRefundFollowUpPath(lineId, true)}/complete`, change);
  return data;
}

export async function listSteadfastCodRefundQueue(page: number, filters: CodRefundQueueFilters, mine: boolean) {
  const { data } = await axios.get<{ rows: CodRefundQueueRow[]; page: number; hasNext: boolean; count: number; payablePoisha: number; asOfDate: string }>(
    mine ? mySteadfastCodRefundQueuePath : steadfastCodRefundQueuePath, { params: { page, ...filters } },
  );
  return data;
}

export async function exportSteadfastCodRefundQueue(filters: CodRefundQueueFilters, asOfDate: string, mine: boolean) {
  const { data } = await axios.get<Blob>(mine ? mySteadfastCodRefundQueuePath : steadfastCodRefundQueuePath, {
    params: { ...filters, format: "csv" }, responseType: "blob",
  });
  downloadBlob(data, `steadfast-cod-refunds-${asOfDate}.csv`);
}

export type CodRefundAction =
  | { action: "approval"; approved: true; previousRefundId: number | null; reason: string; expectedAmountPoisha: number } &
    ({ method: "cash" } | { method: "bank"; bankAccountId: number })
  | ({ refundId: number } & (
    | { action: "approval"; approved: false }
    | { action: "claim"; method: CodRefundMethod }
    | { action: "release"; unpaid: true }
    | { action: "post"; method: "cash" }
    | { action: "post"; method: "bank"; bankReference: string }
    | { action: "reversal/approval"; approved: false; recoveryId: number }
    | { action: "reversal/approval"; approved: true; entryDate: string; reason: string; amountPoisha: number; recoveryReference: string }
    | { action: "reversal/post"; method: CodRefundMethod; fundsRecovered: true; recoveryId: number }
  ));

export type SteadfastCodRefund = {
  id: number; amountPoisha: number; method: CodRefundMethod; reason: string;
  bankAccountId: number | null; bankAccountName: string | null; bankReference: string | null;
  approvedAt: string; approvedBy: number; claimedAt: string | null; claimedBy: number | null;
  postedAt: string | null; journalId: number | null; journalEntryNo: string | null; journalEntryDate: string | null;
  reversedPoisha: number; reversalPostedAt: string | null;
  recoveries: {
    id: number; amountPoisha: number; entryDate: string; reason: string; recoveryReference: string | null;
    postedAt: string | null; journalId: number | null; journalEntryNo: string | null;
  }[];
};

export interface SslcommerzPayout {
  id: number;
  reference: string;
  status: PayoutStatus;
  depositReference: string | null;
  depositDate: string | null;
  depositPoisha: number | null;
  depositCount: number;
  settlementImportId: number | null;
  depositImportId: number | null;
  paymentsPoisha: number;
  refundsPoisha: number;
  feesPoisha: number;
  adjustmentDebitsPoisha: number;
  adjustmentCreditsPoisha: number;
  chargebacksPoisha: number;
  recoveriesPoisha: number;
  balanceOffsetsPoisha: number;
  expectedPoisha: number | null;
  differencePoisha: number | null;
  exceptions: number;
  entries: number;
  approvedAt: string | null;
  approvedBy: number | null;
  postedJournalId: number | null;
  postedBankAccountId: number | null;
  completedAt: string | null;
  settlementDate: string | null;
  nonBankDisposition: "zero_net" | "carry_forward" | null;
  carryForwardReference: string | null;
  carriedPoisha: number | null;
  reversalStatus?: "approved" | "posted" | null;
}

export interface SslcommerzPayoutDetail extends SslcommerzPayout {
  reversal?: {
    reason: string; entryDate: string; approvedAt: string; approvedBy: number;
    postedAt: string | null; postedBy: number | null;
    journals: { originalJournalId: number; reversalJournalId: number; entryNo: string }[];
    restoredOrders: { saleId: number; restoredDuePoisha: number }[];
  } | null;
  reclassificationJournal?: { id: number; entryNo: string; entryDate: string } | null;
  journal: { entryNo: string; status: "posted" | "reversed"; postedAt: string | null; postedBy: number | null } | null;
  bankAccountName: string | null;
  deposits: {
    id: number;
    reference: string;
    amountPoisha: number;
    depositDate: string;
    journalId: number | null;
    journal: { entryNo: string; status: "posted" | "reversed"; postedAt: string | null } | null;
    bankAccountName: string | null;
  }[];
  lines: {
    id: number;
    kind: PayoutLineKind;
    reference: string;
    relatedReference: string | null;
    grossPoisha: number;
    feePoisha: number;
    matchStatus: PayoutLineStatus;
    saleId: number | null;
    localPoisha: number | null;
    manualCollections?: { paymentId: number; journalId: number; grossPoisha: number }[];
    unexpectedCod?: boolean;
    codRefund?: SteadfastCodRefund | null;
    codRefundHistory?: SteadfastCodRefund[];
    codRefundPayablePoisha?: number;
  }[];
}

type ImportResult = { duplicate: boolean; importedPayouts: number; unchangedPayouts: number };
type NativeOptions = { headerRow: number; worksheet?: string };

async function uploadNativeSettlement<T>(file: File, provider: PayoutProvider, options: NativeOptions & {
  lastRow?: number; mapping?: string; payoutReference?: string;
}) {
  if (!/\.(csv|xlsx)$/i.test(file.name) || file.size === 0 || file.size > 1_000_000) {
    throw new Error("Select a nonempty CSV or XLSX settlement report of at most 1 MB.");
  }
  const { data } = await axios.post<T>(`${payoutPath(provider)}/native-settlement`, file, {
    params: { filename: file.name, ...options }, headers: { "Content-Type": "application/octet-stream" },
  });
  return data;
}

export function inspectNativeSettlement(file: File, provider: PayoutProvider, options: NativeOptions) {
  return uploadNativeSettlement<{
    headers: string[]; worksheet: string; worksheets: string[]; suggestedMapping?: Record<string, string>;
  }>(file, provider, options);
}

export function importNativeSettlement(file: File, provider: PayoutProvider, options: NativeOptions & { lastRow?: number; payoutReference?: string }, mapping: Record<string, string>) {
  return uploadNativeSettlement<ImportResult>(file, provider, {
    ...options, mapping: JSON.stringify(mapping),
  });
}

export async function listPayouts(page: number, provider: PayoutProvider) {
  const { data } = await axios.get<{ rows: SslcommerzPayout[]; hasNext: boolean }>(payoutPath(provider), { params: { page } });
  return data;
}

export async function getPayout(id: number, provider: PayoutProvider) {
  const { data } = await axios.get<SslcommerzPayoutDetail>(`${payoutPath(provider)}/${id}`);
  return data;
}

export async function setSteadfastReversalApproval(id: number, approval: { approved: true; entryDate: string; reason: string } | { approved: false }) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${payoutPath("steadfast")}/${id}/reversal/approval`, approval);
  return data;
}

export async function postSteadfastReversal(id: number) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${payoutPath("steadfast")}/${id}/reversal/post`);
  return data;
}

export async function getSteadfastRefundAccounts() {
  const { data } = await axios.get<{ id: number; name: string }[]>(`${payoutPath("steadfast")}/refund-accounts`);
  return data;
}

export async function changeSteadfastCodRefund(payoutId: number, lineId: number, { action, ...body }: CodRefundAction) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${payoutPath("steadfast")}/${payoutId}/lines/${lineId}/refund/${action}`, body);
  return data;
}

async function readPayoutCsv(file: File) {
  if (!file.name.toLowerCase().endsWith(".csv") || file.size === 0 || file.size > 60_000) {
    throw new Error("Select a nonempty CSV file of at most 60 KB.");
  }
  return file.text();
}

const refundConfirmationPath = `${steadfastCodRefundQueuePath}/bulk/bank-confirmations`;
export const steadfastRefundConfirmationHistoryKey = ["steadfast-refund-confirmation-history"] as const;

type RefundConfirmationHistoryOutcome = {
  row: number; payoutId: number; lineId: number; refundId: number; consignment: string; amountPoisha: number;
} & ({ status: "posted"; journalId: number } | { status: "rejected" | "duplicate" | "skipped"; message: string });

export type RefundConfirmationHistoryBatch = {
  id: number; actorUserId: number | null; actorName: string | null; submittedAt: string; hasRejectedRows: boolean;
  sourceBatchId: number | null; review: { row: number; resolvedByBatchId: number | null }[];
  outcomes: RefundConfirmationHistoryOutcome[];
};

export type RefundConfirmationHistoryFilters = {
  from?: string; to?: string; actor?: string; outcome?: RefundConfirmationHistoryOutcome["status"] | "needs_review"; batchId?: number;
};

export async function listSteadfastRefundConfirmationHistory(page: number, filters: RefundConfirmationHistoryFilters) {
  const { data } = await axios.get<{ rows: RefundConfirmationHistoryBatch[]; hasNext: boolean }>(
    `${refundConfirmationPath}/history`, { params: { ...filters, page } },
  );
  return data;
}

export async function listSteadfastRefundConfirmationHistoryStaff() {
  const { data } = await axios.get<{ id: number | null; name: string | null }[]>(`${refundConfirmationPath}/history/staff`);
  return data;
}

export async function exportSteadfastRefundConfirmationHistory(filters: RefundConfirmationHistoryFilters) {
  const { data } = await axios.get<Blob>(`${refundConfirmationPath}/history`, {
    params: { ...filters, format: "csv" }, responseType: "blob",
  });
  downloadBlob(data, filters.outcome === "needs_review" ? "steadfast-bank-confirmations-needs-review.csv" : "steadfast-bank-confirmation-history.csv");
}

export async function downloadSteadfastRefundBatchRejections(batchId: number) {
  const { data } = await axios.get<Blob>(`${refundConfirmationPath}/history/${batchId}/rejections`, { responseType: "blob" });
  downloadBlob(data, `steadfast-refund-batch-${batchId}-rejected.csv`);
}

export async function previewSteadfastRefundConfirmations({ file, sourceBatchId }: { file: File; sourceBatchId?: number | undefined }) {
  const csv = await readPayoutCsv(file);
  const { data } = await axios.post<{
    results: RefundConfirmationPreviewRow[]; hasFileDuplicates: boolean; rejectedCsv: string | null; sourceBatchId: number | null;
  }>(
    `${refundConfirmationPath}/preview`, { csv, sourceBatchId },
  );
  return { ...data, csv };
}

export async function importSteadfastRefundConfirmations({ csv, records, sourceBatchId }: {
  csv: string; records: number[]; sourceBatchId?: number | undefined;
}) {
  const { data } = await axios.post<{ results: RefundConfirmationResult[] }>(
    refundConfirmationPath, { csv, records, fundsPaid: true, sourceBatchId },
  );
  return data.results;
}

export function downloadSteadfastRefundConfirmationRejections(csv: string) {
  downloadBlob(new Blob([csv], { type: "text/csv" }), "steadfast-refund-confirmation-rejections.csv");
}

export function downloadSteadfastRefundConfirmationTemplate(rows: CodRefundQueueRow[]) {
  const header = "payout_id,line_id,refund_id,consignment_id,bank_account_id,amount_bdt,bank_reference";
  const records = rows.map((row) => [
    row.payoutId, row.lineId, row.approvedRefundId, row.consignment, row.refundBankAccountId,
    ((row.approvedPoisha ?? 0) / 100).toFixed(2), "",
  ].join(","));
  downloadBlob(new Blob([[header, ...records].join("\r\n") + "\r\n"], { type: "text/csv" }), "steadfast-refund-confirmations.csv");
}

export async function importPayout(kind: PayoutImportKind, file: File, provider: PayoutProvider) {
  const { data } = await axios.post<ImportResult>(
    `${payoutPath(provider)}/imports`, { kind, filename: file.name, csv: await readPayoutCsv(file) },
  );
  return data;
}

export async function rematchPayout(id: number, provider: PayoutProvider) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${payoutPath(provider)}/${id}/rematch`);
  return data;
}

export async function setPayoutApproval(id: number, approved: boolean, provider: PayoutProvider, nonBank?: NonBankApproval) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${payoutPath(provider)}/${id}/approval`, { approved, ...(nonBank && { nonBank }) });
  return data;
}

export async function getPayoutPostingAccounts(provider: PayoutProvider) {
  const { data } = await axios.get<{ id: number; name: string }[]>(`${payoutPath(provider)}/posting-accounts`);
  return data;
}

export async function postPayout(id: number, deposits: { depositId: number; bankAccountId: number }[], provider: PayoutProvider) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${payoutPath(provider)}/${id}/post`, { deposits });
  return data;
}

export async function downloadPayoutTemplate(kind: PayoutImportKind, provider: PayoutProvider) {
  const { data } = await axios.get<Blob>(`${payoutPath(provider)}/templates/${kind}`, { responseType: "blob" });
  downloadBlob(data, `${provider}-${kind}-template.csv`);
}

function downloadBlob(data: Blob, filename: string) {
  const url = URL.createObjectURL(data);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

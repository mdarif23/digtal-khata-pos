import axios from "@/api/axios.js";

const path = "/finance/sslcommerz-payouts";
export type PayoutImportKind = "settlement" | "deposit";
export type PayoutStatus = "awaiting_settlement" | "awaiting_deposit" | "review" | "matched" | "zero_net";
export type PayoutLineStatus = "matched" | "reported_fee" | "missing" | "amount_mismatch" | "ambiguous" | "duplicate";

export interface SslcommerzPayout {
  id: number;
  reference: string;
  status: PayoutStatus;
  depositReference: string | null;
  depositDate: string | null;
  depositPoisha: number | null;
  settlementImportId: number | null;
  depositImportId: number | null;
  paymentsPoisha: number;
  refundsPoisha: number;
  feesPoisha: number;
  expectedPoisha: number | null;
  differencePoisha: number | null;
  exceptions: number;
  entries: number;
  approvedAt: string | null;
  approvedBy: number | null;
  postedJournalId: number | null;
  postedBankAccountId: number | null;
}

export interface SslcommerzPayoutDetail extends SslcommerzPayout {
  journal: { entryNo: string; status: "posted" | "reversed"; postedAt: string | null; postedBy: number | null } | null;
  bankAccountName: string | null;
  lines: {
    id: number;
    kind: "payment" | "refund" | "fee";
    reference: string;
    grossPoisha: number;
    feePoisha: number;
    matchStatus: PayoutLineStatus;
    saleId: number | null;
    localPoisha: number | null;
  }[];
}

export async function listSslcommerzPayouts(page: number) {
  const { data } = await axios.get<{ rows: SslcommerzPayout[]; hasNext: boolean }>(path, { params: { page } });
  return data;
}

export async function getSslcommerzPayout(id: number) {
  const { data } = await axios.get<SslcommerzPayoutDetail>(`${path}/${id}`);
  return data;
}

export async function importSslcommerzPayout(kind: PayoutImportKind, file: File) {
  if (!file.name.toLowerCase().endsWith(".csv") || file.size === 0 || file.size > 60_000) {
    throw new Error("Select a nonempty CSV file of at most 60 KB.");
  }
  const { data } = await axios.post<{ duplicate: boolean; importedPayouts: number; unchangedPayouts: number }>(
    `${path}/imports`, { kind, filename: file.name, csv: await file.text() },
  );
  return data;
}

export async function rematchSslcommerzPayout(id: number) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${path}/${id}/rematch`);
  return data;
}

export async function setSslcommerzPayoutApproval(id: number, approved: boolean) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${path}/${id}/approval`, { approved });
  return data;
}

export async function getSslcommerzPostingAccounts() {
  const { data } = await axios.get<{ id: number; name: string }[]>(`${path}/posting-accounts`);
  return data;
}

export async function postSslcommerzPayout(id: number, bankAccountId: number) {
  const { data } = await axios.post<SslcommerzPayoutDetail>(`${path}/${id}/post`, { bankAccountId });
  return data;
}

export async function downloadPayoutTemplate(kind: PayoutImportKind) {
  const { data } = await axios.get<Blob>(`${path}/templates/${kind}`, { responseType: "blob" });
  const url = URL.createObjectURL(data);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `sslcommerz-${kind}-template.csv`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

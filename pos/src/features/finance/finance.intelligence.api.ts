import api from "@/api/axios";
import type { CashRisk } from "./finance.cashRisk.api";
import type { ErrorMetrics } from "./finance.forecast.api";

export type IntelligencePeriod = "30" | "60" | "90";
export type FinancingInstallment = { date: string; principal: string; interest: string };
export type FinancingLoan = {
  id: number; lenderName: string; principal: string; loanDate: string; dueDate: string | null; status: string;
  effective: boolean; revision: number; reference: string | null; repaidPrincipal: string; repaidInterest: string; principalOutstanding: string | null;
  schedule: FinancingInstallment[];
  installments: (FinancingInstallment & { total: string; principalDue: string; interestDue: string; remaining: string; status: "settled" | "overdue" | "partial" | "scheduled" })[];
};
export type LocationLiquidityRow = {
  id: number | null; name: string; status: string; recorded: string | null; available: string | null; receipts: string | null; payments: string | null;
  operatingPayments: string | null; supplierPayments: string | null; payrollPayments: string | null; transfersIn: string | null; transfersOut: string | null;
  plannedReceipts: string; plannedPayments: string; peakScheduledCashNeed: string; peakDate: string | null;
  accounts: { id: number; name: string; recorded: string | null; available: string | null; currency: string | null; reason: string }[];
};
export type Intelligence = {
  asOf: string; currency: string; available: string | null; recordedCash: string | null;
  workingCapital: { currentAssets: string | null; currentLiabilities: string | null; workingCapital: string | null; operating: string | null;
    currentRatio: number | null; quickRatio: number | null; cashRatio: number | null; inventory: string | null; receivables: string | null;
    tradePayables: string | null; reasons: string[] };
  cycle: { from: string; to: string; cycleDays: number | null;
    dimensions: { key: string; name: string; basis: string; average: string | null; turnover: string | null; days: number | null; reason: string | null }[] };
  runway: { monthly: { month: string; inflow: string | null; outflow: string | null; net: string | null; complete: boolean }[];
    averageMonthlyBurn: string | null; runwayMonths: number | null; reason: string | null; forecastThrough: string;
    firstShortage: string | null; firstReserveBreach: string | null; confidence: CashRisk["confidence"] };
  health: { assessment: "insufficient" | "preliminary" | "established"; known: number;
    dimensions: { name: string; state: "stable" | "review" | "unavailable"; metric: string | null; threshold: string; action: string; href: string }[] };
  liquidity: { from: string; to: string; forecastThrough: string; rows: LocationLiquidityRow[] };
};

export async function fetchIntelligence(days: IntelligencePeriod) {
  return (await api.get<Intelligence>("/finance/intelligence", { params: { days } })).data;
}

export async function fetchIntelligenceBacktest(days: IntelligencePeriod) {
  return (await api.get<{ through: string; earliest: string; horizon: IntelligencePeriod;
    windows: { id: number; model: string; from: string; to: string }[];
    models: { model: string; inflow: ErrorMetrics | null; outflow: ErrorMetrics | null; closing: ErrorMetrics | null }[];
  }>("/finance/intelligence/backtest", { params: { days } })).data;
}

export async function fetchFinancing() {
  return (await api.get<{ asOf: string; currency: string; loans: FinancingLoan[] }>("/finance/financing")).data;
}

export async function updateFinancing(id: number, input: { revision: number; reference: string; installments: FinancingInstallment[] }) {
  return (await api.put(`/finance/loans/${id}/schedule`, input)).data;
}

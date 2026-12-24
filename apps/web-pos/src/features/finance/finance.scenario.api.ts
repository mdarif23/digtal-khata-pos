import api from "@/api/axios";
import type { CashRisk, CashRiskSettings } from "./finance.cashRisk.api";
import type { ForecastRow } from "./finance.forecast.api";

export const movementNames = {
  equipment: "Equipment purchase", withdrawal: "Owner withdrawal", capital: "Capital contribution", purchase: "Inventory purchase",
  payroll: "Additional payroll", rent: "Additional rent", expansion: "Expansion cost", clearance: "Inventory clearance receipts",
  loan: "Loan proceeds", loan_repayment: "Loan payment", expense: "Other operating expense",
} as const;
export type ScenarioMovement = { kind: keyof typeof movementNames; date: string; amount: string; note: string };
export type ScenarioAssumptions = {
  salesChangePercent: number; collectionShiftDays: number; settlementDelayDays: number;
  movements: ScenarioMovement[]; supplierReschedules: { id: string; originalDate: string; agreedDate: string }[];
};
type Horizon = CashRiskSettings["horizon"];
type ScenarioBalance = ForecastRow & { cashClosing: string; availableClosing: string | null };
export type ScenarioResult = {
  key: string; label: string; assumptions: ScenarioAssumptions; ignored: string[];
  outside: { count: number; inflow: string; outflow: string }; additionalCommitments: string;
  basis: CashRisk["basis"]; confidence: CashRisk["confidence"]; shortage: CashRisk["shortage"]; reserve: CashRisk["reserve"];
  closingCash: string | null; inflow: string | null; outflow: string | null;
  daily: (ScenarioBalance & { date: string })[]; monthly: (ScenarioBalance & { month: string; from: string; to: string })[];
};
export type ScenarioPreview = {
  origin: string; from: string; to: string; cutoffAt: string; currency: string; timezone: string;
  horizon: Horizon; recordedOpening: string | null; availableOpening: string | null;
  supplierPayments: { id: string; date: string; reference: string; title: string; amount: string }[];
  scenarios: ScenarioResult[];
};
export type ScenarioRequest = { horizon: Horizon; custom?: ScenarioAssumptions; savedIds: number[]; currency?: string };
export type SaveScenarioRequest = { name: string; currency: string; horizon: Horizon; assumptions: ScenarioAssumptions; requestId: string };
export type SavedScenario = { id: number; name: string; currency: string; horizon: Horizon; assumptions: ScenarioAssumptions; createdAt: string };
const path = "/finance/scenarios";

export async function previewScenarios(input: ScenarioRequest) {
  return (await api.post<ScenarioPreview>(`${path}/preview`, input)).data;
}

export async function listScenarios(before: number | null) {
  return (await api.get<{ rows: SavedScenario[]; nextBefore: number | null }>(path, { params: before === null ? undefined : { before } })).data;
}

export async function saveScenario(input: SaveScenarioRequest) {
  return (await api.post<SavedScenario>(path, input)).data;
}

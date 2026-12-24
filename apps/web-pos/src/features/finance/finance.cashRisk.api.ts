import api from "@/api/axios";
import type { CashForecast, ForecastEvent } from "./finance.forecast.api";

export const cashRiskHorizons = ["7", "14", "30", "60", "90"] as const;
export type CashRiskSettings = {
  reserveMethod: "none" | "fixed" | "expense_days";
  reserveAmount: string | null;
  reserveDays: number | null;
  horizon: (typeof cashRiskHorizons)[number];
  alertsEnabled: boolean;
  cooldownHours: number;
};
export type CashRiskEvent = ForecastEvent & { title: string };
export type CashRisk = {
  asOf: string; to: string; currency: string;
  basis: "unavailable" | "recorded_cash" | "lower_of_recorded_and_available";
  confidence: Pick<CashForecast["confidence"], "level" | "reasons">;
  currentAvailable: string | null;
  shortage: {
    firstDate: string | null; firstRecoveryDate: string | null; minimumBalance: string | null;
    minimumDate: string | null; maxFundingGap: string | null;
  };
  reserve: {
    target: string | null; currentCoveragePercent: string | null; currentShortfall: string | null;
    cashAboveReserve: string | null; firstBreachDate: string | null; daysBelowReserve: number | null;
    minimumCoveragePercent: string | null; maxFundingGap: string | null;
  };
  obligations: CashRiskEvent[];
  expectedReceipts: CashRiskEvent[];
  negativeAccounts: { id: number; name: string; balance: string | null; currency: string | null }[];
  recommendations: { code: string; action: string; reason: string; href: string }[];
  policy: CashRiskSettings & { currency: string };
};

export async function fetchCashRisk() {
  return (await api.get<CashRisk>("/finance/cash-risk")).data;
}

export async function saveCashRiskPolicy(settings: CashRiskSettings) {
  return (await api.put<CashRisk["policy"]>("/finance/cash-risk/policy", settings)).data;
}

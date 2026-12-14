import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { CashRiskPage } from "./CashRiskPage";
import { fetchCashRisk, saveCashRiskPolicy, type CashRisk } from "../finance.cashRisk.api";

vi.mock("../finance.cashRisk.api", async (original) => ({
  ...await original<typeof import("../finance.cashRisk.api")>(), fetchCashRisk: vi.fn(), saveCashRiskPolicy: vi.fn(),
}));

it("shows shortage and reserve evidence and saves expense-day settings", async () => {
  const data: CashRisk = {
    asOf: "2026-12-10", to: "2026-12-17", currency: "BDT", basis: "lower_of_recorded_and_available",
    confidence: { level: "limited", reasons: ["Some cash accounts have no recent balance check."] }, currentAvailable: "80.00",
    shortage: { firstDate: "2026-12-12", firstRecoveryDate: "2026-12-13", minimumBalance: "-40.00", minimumDate: "2026-12-12", maxFundingGap: "40.00" },
    reserve: { target: "50.00", currentCoveragePercent: "160.00", currentShortfall: "0.00", cashAboveReserve: "30.00",
      firstBreachDate: "2026-12-12", daysBelowReserve: 1, minimumCoveragePercent: "0.00", maxFundingGap: "90.00" },
    obligations: [{ id: "rent", date: "2026-12-12", category: "recurring", direction: "out", amount: "120.00",
      confidence: "estimated", title: "Shop rent", reference: "Template #4", basis: "Configured recurrence" }], expectedReceipts: [], negativeAccounts: [],
    recommendations: [{ code: "fund_shortfall", action: "Review funding", reason: "Cash first falls below zero on 2026-12-12.", href: "/finance/forecasts" }],
    policy: { currency: "BDT", reserveMethod: "fixed", reserveAmount: "50.00", reserveDays: null, horizon: "7", alertsEnabled: false, cooldownHours: 24 },
  };
  vi.mocked(fetchCashRisk).mockResolvedValue(data);
  vi.mocked(saveCashRiskPolicy).mockResolvedValue(data.policy);
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><CashRiskPage /></QueryClientProvider></MemoryRouter>);

  expect(await screen.findByText("BDT 40.00")).toBeVisible();
  expect(screen.getByText("BDT 90.00")).toBeVisible();
  expect(screen.getByText("Some cash accounts have no recent balance check.")).toBeVisible();
  expect(screen.getByRole("link", { name: "Shop rent" })).toHaveAttribute("href", "/finance/calendar?date=2026-12-12");
  expect(screen.getByRole("link", { name: "Review funding" })).toHaveAttribute("href", "/finance/forecasts");

  fireEvent.change(screen.getByLabelText("Reserve method"), { target: { value: "expense_days" } });
  fireEvent.change(screen.getByLabelText("Monthly essential expenses (BDT)"), { target: { value: "60000.00" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: /days to cover/i }), { target: { value: "60" } });
  fireEvent.change(screen.getByLabelText("Risk horizon"), { target: { value: "30" } });
  fireEvent.click(screen.getByLabelText("Notify business owners in-app"));
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await waitFor(() => expect(saveCashRiskPolicy).toHaveBeenCalledWith({ reserveMethod: "expense_days", reserveAmount: "60000.00",
    reserveDays: 60, horizon: "30", alertsEnabled: true, cooldownHours: 24 }, expect.anything()));
  expect(await screen.findByText("Settings saved.")).toBeVisible();
});

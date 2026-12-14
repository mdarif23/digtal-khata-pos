import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { fetchFinancing, fetchIntelligence, fetchIntelligenceBacktest, updateFinancing, type FinancingLoan, type Intelligence } from "../finance.intelligence.api";
import { FinancialIntelligencePage } from "./FinancialIntelligencePage";
import { FinancingSchedulesPage } from "./FinancingSchedulesPage";

vi.mock("../finance.intelligence.api", () => ({ fetchFinancing: vi.fn(), fetchIntelligence: vi.fn(), fetchIntelligenceBacktest: vi.fn(), updateFinancing: vi.fn() }));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ hasPermission: () => true }) }));

function open(child: React.ReactNode, path = "/finance/intelligence") {
  render(<MemoryRouter initialEntries={[path]}><QueryClientProvider client={new QueryClient()}>{child}</QueryClientProvider></MemoryRouter>);
}

it("labels incomplete metrics, separates shared cash and invokes the saved-forecast backtest", async () => {
  const data: Intelligence = {
    asOf: "2026-12-11", currency: "BDT", available: "140.00", recordedCash: "140.00",
    workingCapital: { currentAssets: null, currentLiabilities: null, workingCapital: null, operating: "55.00", currentRatio: null, quickRatio: null,
      cashRatio: null, inventory: "50.00", receivables: "15.00", tradePayables: "10.00", reasons: ["Confirm loan maturity dates."] },
    cycle: { from: "2026-11-11", to: "2026-12-10", cycleDays: null, dimensions: [{ key: "dio", name: "Inventory days", basis: "Cost of goods sold",
      average: "55.00", turnover: "12.00", days: 137.5, reason: null }] },
    runway: { monthly: [{ month: "2026-11", inflow: "50.00", outflow: "45.00", net: "5.00", complete: true }], averageMonthlyBurn: null,
      runwayMonths: null, reason: "Three complete months are needed.", forecastThrough: "2027-01-10", firstShortage: null, firstReserveBreach: null,
      confidence: { level: "limited", reasons: ["Some obligation dates are missing."] } },
    health: { assessment: "preliminary", known: 1, dimensions: [{ name: "Reserve coverage", state: "review", metric: "80%",
      threshold: "At least 100%", action: "Review reserve", href: "/finance/cash-risk" }] },
    liquidity: { from: "2026-11-11", to: "2026-12-10", forecastThrough: "2027-01-10", rows: [
      { id: 1, name: "North branch", status: "active", recorded: "40.00", available: "40.00", receipts: "50.00", payments: "10.00", operatingPayments: "10.00", supplierPayments: "10.00", payrollPayments: "0.00",
        transfersIn: "0.00", transfersOut: "0.00", plannedReceipts: "0.00", plannedPayments: "20.00", peakScheduledCashNeed: "20.00", peakDate: "2026-12-15",
        accounts: [{ id: 1, name: "North bank", recorded: "40.00", available: "40.00", currency: "BDT", reason: "All posted lines identify this location" }] },
      { id: null, name: "Shared or unallocated", status: "shared", recorded: "100.00", available: "100.00", receipts: "0.00", payments: "0.00", operatingPayments: "0.00", supplierPayments: "0.00", payrollPayments: "0.00",
        transfersIn: "0.00", transfersOut: "0.00", plannedReceipts: "0.00", plannedPayments: "0.00", peakScheduledCashNeed: "0.00", peakDate: null,
        accounts: [{ id: 2, name: "Central bank", recorded: "100.00", available: "100.00", currency: "BDT", reason: "Cash lines span locations" }] },
    ] },
  };
  vi.mocked(fetchIntelligence).mockResolvedValue(data);
  vi.mocked(fetchIntelligenceBacktest).mockResolvedValue({ through: "2026-12-10", earliest: "2025-12-11", horizon: "30", windows: [], models: [] });
  open(<FinancialIntelligencePage />);
  expect(await screen.findByText(/Preliminary assessment/)).toBeVisible();
  expect(screen.getByText("Three complete months are needed.")).toBeVisible();
  expect(screen.getByText("Central bank")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "North branch" }));
  expect(screen.getByText("North bank")).toBeVisible();
  expect(screen.queryByText("Central bank")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Run saved forecast backtest" }));
  expect(await screen.findByText(/0 completed windows/)).toBeVisible();
  expect(fetchIntelligenceBacktest).toHaveBeenCalledWith("30");
});

it("opens the selected loan and saves dated principal and interest with a revision", async () => {
  const loan: FinancingLoan = {
    id: 4, lenderName: "Bank loan", principal: "100.00", loanDate: "2026-12-01", dueDate: "2027-01-07", status: "active", effective: true,
    revision: 1, reference: "Contract A", repaidPrincipal: "20.00", repaidInterest: "2.00", principalOutstanding: "80.00",
    schedule: [{ date: "2027-01-07", principal: "100.00", interest: "5.00" }],
    installments: [{ date: "2027-01-07", principal: "100.00", interest: "5.00", total: "105.00", principalDue: "80.00", interestDue: "3.00", remaining: "83.00", status: "partial" }],
  };
  vi.mocked(fetchFinancing).mockResolvedValue({ asOf: "2026-12-11", currency: "BDT", loans: [loan] });
  vi.mocked(updateFinancing).mockResolvedValue({});
  open(<FinancingSchedulesPage />, "/finance/financing?loanId=4");
  const installments = await screen.findByRole("row", { name: /2027-01-07 BDT 100.00/ });
  expect(within(installments).getByText("BDT 83.00")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Edit schedule" }));
  fireEvent.change(screen.getByLabelText("Agreement reference"), { target: { value: "Contract B" } });
  fireEvent.change(screen.getByLabelText("Interest (BDT)"), { target: { value: "6.50" } });
  fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
  await waitFor(() => expect(updateFinancing).toHaveBeenCalledWith(4, { revision: 1, reference: "Contract B",
    installments: [{ date: "2027-01-07", principal: "100.00", interest: "6.50" }] }));
  await waitFor(() => expect(screen.queryByLabelText("Agreement reference")).toBeNull());
});

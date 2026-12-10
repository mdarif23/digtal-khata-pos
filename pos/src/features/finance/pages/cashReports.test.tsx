import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { CashFlowPage } from "./CashFlowPage";
import { CashPositionPage } from "./CashPositionPage";

const { useCashPosition, useActualCashFlow } = vi.hoisted(() => ({
  useCashPosition: vi.fn(),
  useActualCashFlow: vi.fn(),
}));
vi.mock("../hooks/useFinance", () => ({ useCashPosition, useActualCashFlow }));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ hasPermission: () => true }) }));
vi.mock("@/features/reports/components/ReportDateFilter", () => ({ ReportDateFilter: () => null }));
vi.mock("@/features/reports/components/ReportChart", () => ({ ReportTrendChart: () => null }));

beforeEach(() => vi.resetAllMocks());

it("shows unresolved cash availability without treating it as zero", () => {
  useCashPosition.mockReturnValue({
    data: {
      status: "recorded", currency: "BDT", asOf: "2026-12-10", openingDate: "2026-12-01",
      recordedCash: "125.00", availableCash: null, restrictedCash: null,
      clearing: [{ code: "1048-SSL", name: "SSLCommerz Clearing", netBalance: "40.00" }],
      accounts: [{
        glAccountId: 1, name: "Bank Accounts", linkedAccountNames: ["Bank A", "Bank B"],
        attribution: "shared_gl", currency: "BDT", recordedBalance: "125.00",
        availableBalance: null, restrictedBalance: null, flags: {},
      }],
    },
  });
  render(<MemoryRouter><CashPositionPage /></MemoryRouter>);
  expect(screen.getByText("Available from ledger")).toBeVisible();
  expect(screen.getByText(/resolve the account issues/i)).toBeVisible();
  expect(screen.getByText(/individual balances unresolved/i)).toBeVisible();
  expect(screen.getByText("SSLCommerz Clearing")).toBeVisible();
  expect(screen.queryByText(/৳0\.00/)).not.toBeInTheDocument();
});

it("shows the recorded range, unclassified activity and the reconciliation result", () => {
  const empty = { inflow: "0.00", outflow: "0.00", net: "0.00" };
  const movement = { inflow: "10.00", outflow: "0.00", net: "10.00" };
  useActualCashFlow.mockReturnValue({
    data: {
      currency: "BDT", openingDate: "2026-12-10",
      report: {
        range: { from: "2026-12-10", to: "2026-12-10" },
        totals: movement,
        reconciliation: { openingBalance: "100.00", closingBalance: "110.00", difference: "0.00" },
        byCategory: { operating: empty, investing: empty, financing: empty, unclassified: movement },
        bySource: [{ sourceType: "manual", category: "unclassified", ...movement }],
        series: [], accounts: [],
        quality: { startsBeforeLedger: true, endsAfterToday: true, unclassifiedEntries: 1 },
      },
    },
  });
  render(<MemoryRouter><CashFlowPage /></MemoryRouter>);
  expect(screen.getByRole("heading", { name: "Actual Cash Flow" })).toBeVisible();
  expect(screen.getByText(/ledger coverage starts 2026-12-10/i)).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Opening cash plus net movement reconciles to closing cash.");
  expect(screen.getByRole("status")).toHaveTextContent("1 cash entry needs a category.");
  expect(screen.getByText("manual")).toBeVisible();
});

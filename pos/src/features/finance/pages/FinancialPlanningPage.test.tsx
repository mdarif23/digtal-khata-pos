import { useSessionStore } from "@/auth/sessionStore";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { fetchPlanningStock, previewPlanning, type Impact, type PlanningPreview, type StockPlanning } from "../finance.planning.api";
import { FinancialPlanningPage } from "./FinancialPlanningPage";

vi.mock("../finance.planning.api", () => ({ fetchPlanningStock: vi.fn(), previewPlanning: vi.fn() }));
vi.mock("@/features/reports/components/ReportChart", () => ({ ReportTrendChart: () => null }));

const origin = "2026-12-10";
const due = "2026-12-14";
const day = { date: origin, inflow: "0.00", outflow: "0.00", committed: "0.00", payment: "0.00", proceeds: "0.00", recordedClose: "100.00",
  availableClose: "100.00", capacityFromDate: "15.00", shortage: false, reserveBreach: false };
const impact: Impact = { status: "within_model", firstShortage: null, firstReserveBreach: null, fundingGap: "0.00", minimumLiquidity: "45.00",
  closingAvailable: "75.00", immediatePayment: "0.00", futurePayment: "0.00", totalPayment: "0.00", paymentsOutside: "0.00", proceedsOutside: "0.00", daily: [day] };
const base: PlanningPreview = {
  origin, to: "2027-01-09", cutoffAt: "2026-12-10T10:00:00Z", currency: "BDT", confidence: { level: "supported", reasons: [] },
  available: "100.00", reserveTarget: "30.00", immediateCapacity: "15.00", baseline: impact, options: [], commitments: [], commitmentCount: 0, recovery: null,
  growth: { periodStart: "2026-12-01", netProfit: "88.00", retainedEarnings: "60.00", owner: { contributed: "200.00", returned: "0.00", distributed: "0.00", position: "200.00" } },
};
const inventory: StockPlanning = {
  currency: "BDT", location: { id: 1, name: "Main Store" }, reorderCount: 1,
  suggestions: [{ variantId: 4, product: "Coffee", variant: "250 g", sku: "COFFEE", available: 5, incoming: 2, supplier: "Main supplier", forecastQuantity: 6,
    reorderQuantity: 7, estimatedCost: "36.00", orderBy: due, forecastConfidence: "medium", projectedDemand: 12, recommendationStatus: "review", stockout: null }],
  recovery: [{ variantId: 5, product: "Tea", variant: "Large", sku: "TEA", classification: "dead_stock", reason: "Last sale 120 days ago.", available: 8, unitLabel: "boxes", carryingValue: "56.00" }],
};

beforeEach(() => {
  vi.resetAllMocks();
  useSessionStore.setState({ businessId: 1, activeLocationId: 1, locations: [{ id: 1, name: "Main Store", locationCode: null, locationType: "store", isDefault: true, status: "active" }] });
  vi.mocked(fetchPlanningStock).mockResolvedValue(inventory);
});

function open(path = "/finance/planning") {
  render(<MemoryRouter initialEntries={[path]}><QueryClientProvider client={new QueryClient()}><FinancialPlanningPage /></QueryClientProvider></MemoryRouter>);
}

it("uses an inventory forecast estimate and compares immediate and scheduled supplier payments", async () => {
  vi.mocked(previewPlanning).mockImplementation(async (input) => ({ ...base, options: (input.options ?? []).map((row, index) => ({ ...impact,
    name: row.name, status: index === 0 ? "breach" : "within_model", firstReserveBreach: index === 0 ? due : null,
    fundingGap: index === 0 ? "21.00" : "0.00", costDifference: index === 0 ? "0.00" : "4.00", obligationsOnRiskDates: [], withPotentialBenefits: null,
  })) }));
  open();
  expect(await screen.findByText("Purchasing capacity from selected date")).toBeVisible();
  expect(await screen.findByText("6 by 2026-12-14")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Use estimate" }));
  fireEvent.click(screen.getByRole("button", { name: "Add supplier option" }));
  const amounts = screen.getAllByLabelText("Amount (BDT)");
  expect(amounts[0]).toHaveValue("36.00");
  fireEvent.change(amounts[1]!, { target: { value: "40.00" } });
  fireEvent.change(screen.getAllByLabelText("Payment date")[1]!, { target: { value: due } });
  fireEvent.change(screen.getByLabelText("Forecast horizon"), { target: { value: "60" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Evaluate payment plan" })).toBeEnabled());
  expect(screen.getAllByLabelText("Amount (BDT)")[1]).toHaveValue("40.00");
  fireEvent.click(screen.getByRole("button", { name: "Evaluate payment plan" }));
  expect(await screen.findByText("Shortage or reserve breach")).toBeVisible();
  expect(within(screen.getByRole("row", { name: /Supplier credit/ })).getByText("Within modeled limits")).toBeVisible();
  expect(previewPlanning).toHaveBeenLastCalledWith({ horizon: "60", currency: "BDT", kind: "purchase", knownPayments: [], options: [
    { name: "Coffee", payments: [{ date: origin, amount: "36.00" }] }, { name: "Supplier credit", payments: [{ date: due, amount: "40.00" }] },
  ] }, expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "Withdrawals" }));
  expect(await screen.findByText("Estimated withdrawal limit from selected date")).toBeVisible();
  expect(screen.getByText("Recorded capital withdrawals")).toBeVisible();
});

it("uses a dead-stock candidate and shows collected cash separately from the gross loss", async () => {
  vi.mocked(previewPlanning).mockImplementation(async (input) => ({ ...base, recovery: input.clearance ? {
    quote: { variantName: "Tea Large", locationName: "Main Store", quantity: 1, costReleased: 7, revenue: 5, tax: 1, cashProceeds: 6, grossProfit: -2, checkoutApprovalRequired: true },
    saleDate: origin, collectionDate: due, collectedPercent: 50, expectedCash: "3.00", cashForPlanning: "2.50", impact,
  } : null }));
  open("/finance/planning?mode=recovery");
  fireEvent.click(await screen.findByRole("button", { name: "Simulate clearance" }));
  fireEvent.change(screen.getByLabelText("Clearance price per unit (BDT)"), { target: { value: "6.00" } });
  fireEvent.change(screen.getByLabelText("Collection date"), { target: { value: due } });
  fireEvent.change(screen.getByLabelText("Expected collection (%)"), { target: { value: "50" } });
  fireEvent.click(screen.getByRole("button", { name: "Estimate cash recovery" }));
  expect(await screen.findByText("Gross profit or loss")).toBeVisible();
  expect(screen.getByText("BDT -2.00")).toBeVisible();
  expect(screen.getByText("BDT 2.50")).toBeVisible();
  await waitFor(() => expect(previewPlanning).toHaveBeenLastCalledWith(expect.objectContaining({ clearance: {
    variantId: 5, locationId: 1, quantity: 1, unitPrice: "6.00", saleDate: origin, collectionDate: due, collectedPercent: 50,
  } }), expect.anything()));
});

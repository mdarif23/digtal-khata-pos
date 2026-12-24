import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import InventoryHealthPage from "./InventoryHealthPage";
// Load the real chart module before the timed interaction with the lazy panel.
import "./InventoryTrendPanel";
import { downloadHealthExport, getHealthSummary, getStockWorklist, getVariantHealth, type HealthSummary, type StockPage, type VariantHealth } from "./inventoryHealth.api";
import { getInventoryInsights, type InsightData } from "./inventoryInsights.api";
import { getAction, getActions, previewClearance, updateAction, type ActionDetail, type ActionRow } from "./inventoryActions.api";

import { getAlertSettings, getInventoryAlerts, getInventoryTrends, saveAlertSettings, type AlertSettings } from "./inventoryMonitoring.api";

vi.mock("./inventoryMonitoring.api", async (original) => ({
  ...await original<typeof import("./inventoryMonitoring.api")>(),
  getAlertSettings: vi.fn(), getInventoryAlerts: vi.fn(), getInventoryTrends: vi.fn(), saveAlertSettings: vi.fn(),
}));

import { getStockBalancing } from "./inventoryOperations.api";

vi.mock("./inventoryOperations.api", async (original) => ({
  ...await original<typeof import("./inventoryOperations.api")>(),
  getStockBalancing: vi.fn(),
}));

vi.mock("./inventoryHealth.api", async (original) => ({
  ...await original<typeof import("./inventoryHealth.api")>(),
  getHealthSummary: vi.fn(), getStockWorklist: vi.fn(), getVariantHealth: vi.fn(), downloadHealthExport: vi.fn(),
}));

vi.mock("./inventoryInsights.api", async (original) => ({
  ...await original<typeof import("./inventoryInsights.api")>(),
  getInventoryInsights: vi.fn(),
}));
vi.mock("./inventoryActions.api", async (original) => ({
  ...await original<typeof import("./inventoryActions.api")>(),
  getActions: vi.fn(), getAction: vi.fn(), updateAction: vi.fn(), previewClearance: vi.fn(),
}));

const scope = { locationIds: [7], asOf: "2026-12-09T05:00:00Z", currency: "BDT", timezone: "Asia/Dhaka" };

const summary: HealthSummary = {
  ...scope, variantLocationCount: 3,
  movementCounts: { dead_stock: 1, at_risk: 0, slow_moving: 1, never_sold: 0, healthy: 1, fast_moving: 0, new_product: 0, out_of_stock: 0, insufficient_data: 0 },
  dataQuality: { unpricedRows: 0, inconsistentRows: 0, incompleteSalesRows: 0 },
  valuation: { knownInventoryCost: "2000.00", deadStockCapital: "500.00", deadStockCapitalPercentage: 25, neverSoldCapital: "0.00", pricedStockRows: 3, stockedRows: 3 },
};

const worklist: StockPage = {
  ...scope, total: 26, page: 1, limit: 25, canViewCost: true, categories: [{ id: 2, name: "Stationery" }], brands: [],
  rows: [{
    variantId: 11, variantName: "Notebook", sku: "NB-11", categoryName: "Stationery", brandName: null,
    locationId: 7, locationName: "Main branch", unitLabel: "pcs", classification: "dead_stock", reason: "Last retained sale was 95 days ago.",
    onHand: 5, available: 5, reserved: 0, expired: 0, dataIssue: false,
    lastSoldAt: "2026-09-05T05:00:00Z", daysSinceLastSale: 95, stockCost: "500.00", deadStockCapital: "500.00",
  }],
};

const variant: VariantHealth = {
  ...scope, variantId: 11, variantName: "Notebook", sku: "NB-11", barcode: null, categoryName: "Stationery",
  brandName: null, unitLabel: "pcs", canViewCost: true, sellingPrice: "150.00", soldByWeight: false,
  locations: [{
    locationId: 7, locationName: "Main branch", classification: "dead_stock", reason: "Last retained sale was 95 days ago.", clearanceEligible: true,
    rules: { slowDays: 30, atRiskDays: 60, deadDays: 90, newDays: 30, neverSoldDays: 90, lookbackDays: 30 },
    onHand: 5, expired: 0, onlineReserved: 0, cardReserved: 0, available: 5, lastSoldAt: "2026-09-05T05:00:00Z",
    daysSinceLastSale: 95, netSalesQuantity: 0, observationDays: 30, averageDailySales: 0, coverageDays: null,
    dataQuality: { stockMismatch: false, incompleteSales: false, unpricedQuantity: 0 },
    valuation: { knownInventoryCost: "500.00", applicableKnownCost: "500.00", deadStockCapital: "500.00" },
  }],
  batches: [{ id: 2, locationId: 7, batchNumber: "NB-BATCH", remainingQuantity: 5, expiryDate: null, unitCost: "100.000000", totalBatches: 1 }],
};

beforeEach(() => {
  vi.resetAllMocks();
  useSessionStore.setState({
    businessId: 9, version: 1, user: { id: 4 }, permissions: ["*"],
    locations: [{ id: 7, name: "Main branch", locationCode: null, locationType: "store", isDefault: true, status: "active" }],
  });
  vi.mocked(getHealthSummary).mockResolvedValue(summary);
  vi.mocked(getStockWorklist).mockImplementation(async (_filters, page, limit) => ({ ...worklist, page, limit }));
  vi.mocked(getVariantHealth).mockResolvedValue(variant);
});

function open(path = "/inventory-health") {
  render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/inventory-health" element={<InventoryHealthPage />} />
        <Route path="/inventory-health/variants/:variantId" element={<InventoryHealthPage />} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>);
}

it("loads the overview and drills into its dead-stock worklist in the chosen location", async () => {
  const user = userEvent.setup();
  open();
  expect(await screen.findByText("৳2,000.00")).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText("Location scope"), "7");
  await waitFor(() => expect(getHealthSummary).toHaveBeenLastCalledWith(7, expect.any(AbortSignal)));
  await user.click(await screen.findByRole("link", { name: "View dead stock capital" }));
  expect(await screen.findByRole("link", { name: "Notebook at Main branch" })).toBeInTheDocument();
  expect(getStockWorklist).toHaveBeenLastCalledWith(expect.objectContaining({ locationId: 7, classification: "dead_stock" }), 1, 25, expect.any(AbortSignal));
});

it("requests the next server page, resets the page on search and exports the current filters", async () => {
  const user = userEvent.setup();
  open("/inventory-health?view=stock&locationId=7");
  await user.click(await screen.findByRole("button", { name: "Next page" }));
  await waitFor(() => expect(getStockWorklist).toHaveBeenLastCalledWith(expect.objectContaining({ locationId: 7 }), 2, 25, expect.any(AbortSignal)));
  await user.type(screen.getByRole("searchbox"), "NB-11");
  await user.click(screen.getByRole("button", { name: "Search" }));
  await waitFor(() => expect(getStockWorklist).toHaveBeenLastCalledWith(expect.objectContaining({ search: "NB-11" }), 1, 25, expect.any(AbortSignal)));
  await waitFor(() => expect(screen.getByRole("button", { name: "Export CSV" })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: "Export CSV" }));
  expect(downloadHealthExport).toHaveBeenCalledWith(expect.objectContaining({ locationId: 7, search: "NB-11" }), expect.any(AbortSignal));
});

it("opens variant details at the selected branch and returns to the filtered worklist", async () => {
  const user = userEvent.setup();
  open("/inventory-health?view=stock&classification=dead_stock");
  await user.click(await screen.findByRole("link", { name: "Notebook at Main branch" }));
  expect(await screen.findByRole("heading", { name: "Notebook", level: 1 })).toBeInTheDocument();
  expect(screen.getByText("Last retained sale was 95 days ago.")).toBeInTheDocument();
  expect(screen.getByText("NB-BATCH")).toBeInTheDocument();
  expect(getVariantHealth).toHaveBeenCalledWith(11, 7, expect.any(AbortSignal));
  await user.click(screen.getByRole("link", { name: "Back to stock worklist" }));
  expect(await screen.findByLabelText("Movement status")).toHaveValue("dead_stock");
});

it("keeps costs out of restricted worklists and reports an export error", async () => {
  const user = userEvent.setup();
  useSessionStore.setState({ permissions: ["reports.inventory.view"] });
  vi.mocked(getStockWorklist).mockResolvedValue({ ...worklist, canViewCost: false });
  vi.mocked(downloadHealthExport).mockRejectedValue(new Error("Your plan does not include exports."));
  open("/inventory-health?view=stock&sort=cost");
  expect(await screen.findByRole("table", { name: "Inventory stock health" })).toBeInTheDocument();
  expect(getStockWorklist).toHaveBeenCalledWith(expect.objectContaining({ sort: "name" }), 1, 25, expect.any(AbortSignal));
  expect(screen.queryByRole("columnheader", { name: "Known stock cost" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Export CSV" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Your plan does not include exports.");
});

it("opens insights, explains score coverage, and requests a new expiry horizon", async () => {
  const user = userEvent.setup();
  const common = { ...scope, period: { from: "2026-11-09", to: "2026-12-08", days: 30 },
    categories: [{ id: 2, name: "Stationery" }], coverageDays: 30 };
  vi.mocked(getInventoryInsights).mockImplementation(async (filters): Promise<InsightData> => (
    filters.view === "score" ? { ...common, view: "score", expiryDays: 30, score: 74, measuredWeight: 90,
      factors: [{ key: "deadStock", score: 80, weight: 30, evidence: "20% of measured stock cost is exposed.", action: "Review dead stock." }] }
      : { ...common, view: "expiry", expiryDays: filters.expiryDays, expiredCost: "100.00", expiringCost: "200.00",
        urgencyWeight: 30, unpricedBatches: 0, transfersWithoutExpiry: 0, rows: [], total: 0, limit: 25, page: 1 }
  ));
  open("/inventory-health?locationId=7");
  await user.click(await screen.findByRole("link", { name: "Insights" }));
  expect(await screen.findByText("74 / 100")).toBeInTheDocument();
  expect(screen.getByText("20% of measured stock cost is exposed.")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Expiry risk" }));
  expect(await screen.findByText("Known cost expiring within 30 days")).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText("Expiry horizon"), "15");
  expect(await screen.findByText("Known cost expiring within 15 days")).toBeInTheDocument();
  expect(getInventoryInsights).toHaveBeenLastCalledWith(expect.objectContaining({ view: "expiry", locationId: 7, expiryDays: 15 }), expect.any(AbortSignal));
});

const actionRow: ActionRow = {
  key: "7:11:clearance:0", locationId: 7, variantId: 11, type: "clearance", active: true, status: "open", revision: 0,
  trackedAt: null, snoozedUntil: null, knownExposure: "500.00", allowedStatuses: ["under_review", "completed", "dismissed"],
  evidence: { variantName: "Notebook", locationName: "Main branch", sku: "NB-11", unitLabel: "pcs",
    priority: "high", reason: "Last retained sale was 95 days ago.", available: 5, suggestedQuantity: 5, daysSinceLastSale: 95 },
};

it("opens a recommendation, records a review, and shows its history", async () => {
  const user = userEvent.setup();
  const detail: ActionDetail = { ...actionRow, canManage: true, currency: "BDT", timezone: scope.timezone,
    supplierCreditEstimate: null, assigneeUserId: null, assignedTo: null, assignees: [{id: 8, name: "Store manager"}], before: null, history: [] };
  vi.mocked(getActions).mockResolvedValue({ ...scope, rows: [actionRow], page: 1, total: 1, limit: 25, canViewSupplier: true });
  vi.mocked(getAction).mockResolvedValue(detail);
  vi.mocked(updateAction).mockImplementation(async () => {
    const updated: ActionDetail = { ...detail, revision: 1, status: "under_review", assigneeUserId: 8, assignedTo: "Store manager", history: [{
      id: 1, fromStatus: "open", toStatus: "under_review", note: "Review with the store manager.",
      actorName: "Manager", createdAt: scope.asOf, snoozedUntil: null, fromAssigneeName: null, toAssigneeName: "Store manager",
    }] };
    vi.mocked(getAction).mockResolvedValue(updated);
    return updated;
  });
  open("/inventory-health?locationId=7");
  await user.click(screen.getByRole("link", { name: "Action Center" }));
  await user.click(await screen.findByRole("link", { name: "Review clearance for Notebook at Main branch" }));
  await user.selectOptions(await screen.findByLabelText("Status"), "under_review");
  await user.selectOptions(screen.getByLabelText("Assignee"), "8");
  await user.type(screen.getByLabelText("Action note"), "Review with the store manager.");
  await user.click(screen.getByRole("button", { name: "Save action" }));
  expect(await screen.findByText("Review with the store manager.")).toBeInTheDocument();
  expect(updateAction).toHaveBeenCalledWith(actionRow.key, { revision: 0, status: "under_review", assigneeUserId: 8, note: "Review with the store manager." });
});


it("saves monitoring thresholds and keeps alert links in their branch", async () => {
  const user = userEvent.setup();
  const config: AlertSettings = {
    enabled: ["upcoming_expiry"], cooldownHours: 72, highValue: 5000, capitalIncreasePercent: 20,
    coverageDays: 30, expiryDays: 30, scoreDrop: 10, summary: "off", emailSummary: false,
  };
  vi.mocked(getAlertSettings).mockResolvedValue(config);
  vi.mocked(getInventoryAlerts).mockResolvedValue([{
    kind: "upcoming_expiry", subject: "2", locationId: 7, variantId: 11,
    title: "Notebook", detail: "Batch expires soon.", seenAt: scope.asOf,
  }]);
  vi.mocked(saveAlertSettings).mockImplementation(async (settings) => settings);
  open("/inventory-health?view=alerts&locationId=7");
  const stock = await screen.findByRole("link", { name: "View stock" });
  expect(stock).toHaveAttribute("href", expect.stringContaining("branch=7"));
  expect(screen.getByRole("link", { name: "Review batch" })).toHaveAttribute("href", "/reports?tab=batch-expiry&locationId=7&batchId=2");
  const cooldown = await screen.findByLabelText("Cooldown (hours)");
  await user.clear(cooldown);
  await user.type(cooldown, "48");
  await user.click(screen.getByLabelText("Expired inventory"));
  await user.selectOptions(screen.getByLabelText("In-app summary"), "weekly");
  await user.click(screen.getByRole("button", { name: "Save alert settings" }));
  await screen.findByText("Settings saved.");
  expect(vi.mocked(saveAlertSettings).mock.calls[0]?.[0]).toEqual({ ...config, enabled: ["upcoming_expiry", "expired"], cooldownHours: 48, summary: "weekly" });
  expect(getInventoryAlerts).toHaveBeenCalledWith(7, expect.any(AbortSignal));
  await user.click(await screen.findByRole("link", { name: "View stock" }));
  await user.click(screen.getByRole("link", { name: "Back to alerts" }));
  expect(await screen.findByText("Batch expires soon.")).toBeInTheDocument();
});

it("keeps missing dates out of measured trend values and refetches when the date range changes", async () => {
  const user = userEvent.setup();
  const values = { deadStockValue: null, slowStockValue: null, overstockValue: null, expiryRiskValue: null, score: null, turnover: null };
  vi.mocked(getInventoryTrends).mockResolvedValue({ currency: "BDT", timezone: scope.timezone, points: [
    { ...values, day: "2026-12-08", capturedAt: null, methodologyVersion: null, counts: null, inventoryValue: null, partialCosts: false, locationCount: 0 },
    { ...values, day: "2026-12-09", capturedAt: scope.asOf, methodologyVersion: 1, counts: { dead_stock: 1 }, inventoryValue: "780.00", partialCosts: true, locationCount: 1 },
  ] });
  open("/inventory-health?view=trends&locationId=7");
  await user.click(await screen.findByText("Recent snapshot values", {}, { timeout: 5000 }));
  expect(screen.getByText("৳780.00")).toBeInTheDocument();
  expect(screen.queryByText("৳0.00")).not.toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText("Date range"), "30");
  await waitFor(() => expect(getInventoryTrends).toHaveBeenCalledWith(7, "30", expect.any(AbortSignal)));
});

it("shows scoped branch proposals and links to the existing transfer workflow", async () => {
  vi.mocked(getStockBalancing).mockResolvedValue({ targetDays: 30, proposals: [{
    variantId: 11, variantName: "Notebook", unitLabel: "pcs", quantity: 4, fromId: 7, fromName: "Main branch",
    toId: 8, toName: "North branch", sourceFree: 9, destinationFree: 1, destinationIncoming: 2, destinationDailySales: 0.25,
  }] });
  open("/inventory-health?locationId=7&view=balance");
  const link = await screen.findByRole("link", { name: "Review transfer" });
  expect(link).toHaveAttribute("href", "/transfers?fromLocationId=7&toLocationId=8&variantId=11&quantity=4");
  expect(screen.getByText("Main branch → North branch")).toBeInTheDocument();
  expect(getStockBalancing).toHaveBeenCalledWith(7, expect.any(AbortSignal));
});

it("keeps branch balancing out of a stock-only role", async () => {
  useSessionStore.setState({ permissions: ["reports.inventory.view"] });
  open("/inventory-health?view=balance");
  await screen.findByRole("link", { name: "Overview" });
  expect(screen.queryByRole("link", { name: "Stock balancing" })).not.toBeInTheDocument();
  expect(getStockBalancing).not.toHaveBeenCalled();
});

it("simulates a clearance scenario from the variant and leaves recommendation records alone", async () => {
  const user = userEvent.setup();
  vi.mocked(previewClearance).mockResolvedValue({
    currency: "BDT", listPrice: 150, unitPrice: 120, quantity: 5, revenue: 600, tax: 0, cashProceeds: 600,
    netUnitBreakEven: 100, expectedRecovery: 120, contribution: null, contributionNetUnitBreakEven: null,
    available: 25, stockAgeDays: 80, oldestDatedLotDays: null, daysUntilExpiry: null, daysSinceLastSale: 70, dailySalesVelocity: 0.1, nextExpiry: null,
    movement: { reason: "Stock is moving slowly." }, checkoutApprovalRequired: false,
    costReleased: 500, grossProfit: 100, marginPercent: 16.67, belowCost: false, belowMinimum: false,
    serialEstimate: false, taxMethod: "manual_vat",
  });
  open("/inventory-health/variants/11?view=stock&branch=7");
  await user.click(await screen.findByRole("link", { name: "Simulate clearance" }));
  const quantity = await screen.findByLabelText("Expected sale quantity");
  await user.clear(quantity);
  await user.type(quantity, "5");
  const discount = screen.getByLabelText("Discount (%)");
  await user.clear(discount);
  await user.type(discount, "20");
  await user.click(screen.getByRole("button", { name: "Calculate scenario" }));
  expect(await screen.findByText("Estimated outcome")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Draft a 20% promotion" })).toHaveAttribute(
    "href", "/pricing/promotions?clearanceVariant=11&locationId=7&discountPercent=20",
  );
  expect(screen.getByText("16.67%")).toBeInTheDocument();
  expect(previewClearance).toHaveBeenCalledWith({ variantId: 11, locationId: 7, quantity: 5, adjustment: { type: "percentage", value: 20 } });
  expect(updateAction).not.toHaveBeenCalled();
  await user.click(screen.getByRole("link", { name: "Back to variant" }));
  expect(await screen.findByRole("heading", { name: "Notebook", level: 1 })).toBeInTheDocument();
});

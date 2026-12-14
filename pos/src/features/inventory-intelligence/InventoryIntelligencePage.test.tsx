import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { getStockWorklist, getVariantHealth, type StockPage } from "@/features/inventory-health/inventoryHealth.api";
import { exportToCsv } from "@/features/reports/utils/reportUtils";
import InventoryIntelligencePage from "./InventoryIntelligencePage";
import type { DemandSeries, Replenishment } from "./inventoryIntelligence.api";

vi.mock("@/features/inventory-health/inventoryHealth.api", async (original) => ({
  ...await original<typeof import("@/features/inventory-health/inventoryHealth.api")>(),
  getStockWorklist: vi.fn(),
  getVariantHealth: vi.fn(),
}));
vi.mock("@/api/axios", () => ({ default: { get: vi.fn(), head: vi.fn(), post: vi.fn() } }));
vi.mock("@/features/reports/utils/reportUtils", () => ({ exportToCsv: vi.fn() }));
vi.mock("@/components/common/ChartResponsiveContainer", () => ({
  ChartResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const stock: StockPage["rows"][number] = {
  variantId: 12, variantName: "Jasmine tea", sku: "TEA-12", categoryName: "Pantry", brandName: "North",
  locationId: 7, locationName: "Flagship", unitLabel: "pcs", classification: "healthy", reason: "Healthy",
  onHand: 9, available: 8, reserved: 1, expired: 0, dataIssue: false, lastSoldAt: null, daysSinceLastSale: null,
  stockCost: null, deadStockCapital: null,
};
const confidence = {
  level: "medium", reasons: [], evidence: { eligibleShare: 1, nonzeroDays: 20, evaluationFolds: 3, wape: 0.12 },
} as const;
const forecast: DemandSeries["forecast"] = {
  horizon: 30, selected: { model: { method: "moving_average" }, dailyUnits: 3, horizonUnits: 90 },
  confidence: { ...confidence, reasons: [] }, eligibleDays: 24, minimumEligibleDays: 15, stockoutDays: 0, unknownDays: 6,
  observationStart: "2026-11-09", observationEnd: "2026-12-08",
  backtest: { evaluation: { scoredFolds: 3 }, methods: [] },
};
const demand: DemandSeries = {
  asOf: "2026-12-09T04:00:00Z", timezone: "Asia/Dhaka", forecastStart: "2026-12-09", forecast,
  days: [{ day: "2026-12-08", availability: "in_stock", grossUnits: 3, retainedUnits: 3, restockedUnits: 0 }],
};
const projection: Replenishment = {
  availability: { onHand: 9, expired: 0, reserved: 1, sellable: 9, available: 8 },
  forecast, stockout: { date: "2026-12-11", daysRemaining: 3, timing: "projected" }, urgency: "critical",
  coverageDays: 2.67, projectedUnmetUnits: 4, hasUnknownShelfLife: false,
  projectedInventory: [{ day: "2026-12-09", received: 0, expired: 0, demand: 3, unmet: 0, ending: 5 }],
  inbound: [{ kind: "purchase", sourceId: 31, lineId: 55, expectedDate: "2026-12-13", quantity: 6, timing: "scheduled" }],
  leadTime: { source: "configured", days: 5, full: { samples: 0 } },
  safetyStock: { method: "fixed", units: 2 },
  recommendation: {
    status: "order_now", reason: null, reviewDays: 14, protectionDays: 19, reorderPoint: 17, target: 59, position: 14,
    orderBy: "2026-12-09", stockoutBeforeNewReceipt: true, quantity: 45, purchaseUnits: 45,
    purchaseUnit: { label: "pcs", baseUnitsPerUnit: 1 },
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  useSessionStore.setState({
    businessId: 9, version: 1, user: { id: 4 }, permissions: ["*"], activeLocationId: 7,
    locations: [
      { id: 7, name: "Flagship", locationCode: null, locationType: "store", isDefault: true, status: "active" },
      { id: 8, name: "Warehouse", locationCode: null, locationType: "warehouse", isDefault: false, status: "active" },
    ],
  });
  vi.mocked(getStockWorklist).mockImplementation(async (filters, page, limit) => ({
    asOf: demand.asOf, timezone: demand.timezone, currency: "BDT", locationIds: [7], page, limit, total: 26, canViewCost: false,
    categories: [{ id: 2, name: "Pantry" }], brands: [{ id: 3, name: "North" }],
    rows: [{ ...stock, ...(filters.locationId === 8 ? { locationId: 8, locationName: "Warehouse" } : {}) }],
  }));
  vi.mocked(api.get).mockImplementation(async (path) => ({
    data: { data: path.endsWith("/replenishment") ? projection : demand },
  }));
  vi.mocked(api.post).mockImplementation(async (_path, _input, config) => ({
    data: { data: [{ variantId: 12, forecast, plan: config?.headers?.["X-Location-Id"]
      ? { ...projection, hasProjection: true } : null }] },
  }));
  vi.mocked(api.head).mockResolvedValue({ status: 200 });
  vi.mocked(getVariantHealth).mockResolvedValue({
    asOf: demand.asOf, timezone: demand.timezone, currency: "BDT", locationIds: [7],
    variantId: 12, variantName: "Jasmine tea", sku: "TEA-12", barcode: null, categoryName: "Pantry", brandName: "North",
    unitLabel: "pcs", canViewCost: false, sellingPrice: "32", soldByWeight: false, locations: [], batches: [],
  });
});

function open(path = "/inventory-intelligence") {
  return render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={[path]} initialIndex={0}>
      <Routes>
        <Route path="/inventory-intelligence" element={<InventoryIntelligencePage />} />
        <Route path="/inventory-intelligence/variants/:variantId" element={<InventoryIntelligencePage />} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>);
}

it("loads a catalog page, filters by timeline and exports only the shown rows after the existing export gate", async () => {
  const user = userEvent.setup();
  open();
  expect(await screen.findByRole("link", { name: "Jasmine tea at Flagship" }, { timeout: 5000 })).toBeInTheDocument();
  expect(api.post).toHaveBeenCalledWith("/inventory-intelligence/forecast-summary", { variantIds: [12] },
    expect.objectContaining({ params: { window: 30, horizon: 30 }, headers: { "X-Location-Id": "7" } }));
  await user.click(screen.getByRole("button", { name: /4–7 days/ }));
  expect(screen.getByText("No matching variants on this page")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Export page CSV" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: /4–7 days/ }));
  await user.click(screen.getByRole("button", { name: "Export page CSV" }));
  expect(api.head).toHaveBeenCalledWith("/inventory-health/export", {
    params: expect.objectContaining({ locationId: 7 }), signal: expect.any(AbortSignal),
  });
  expect(exportToCsv).toHaveBeenCalledWith("inventory-intelligence", expect.arrayContaining(["Forecast demand"]),
    [expect.arrayContaining(["Jasmine tea", "TEA-12", 90, "2026-12-11", 45])]);
  await user.click(screen.getByRole("button", { name: "Next page" }));
  await waitFor(() => expect(getStockWorklist).toHaveBeenLastCalledWith(expect.anything(), 2, 25, expect.any(AbortSignal)));
  await user.selectOptions(screen.getByLabelText("Category"), "2");
  await waitFor(() => expect(getStockWorklist).toHaveBeenLastCalledWith(expect.objectContaining({ categoryId: 2 }), 1, 25, expect.any(AbortSignal)));
});

it("uses the selected branch and horizon, then preserves scope on the variant drill-down", async () => {
  await import("./VariantForecastDetail");
  const user = userEvent.setup();
  open();
  await screen.findByRole("link", { name: "Jasmine tea at Flagship" });
  await user.selectOptions(screen.getByLabelText("Location"), "8");
  await user.selectOptions(screen.getByLabelText("Forecast horizon"), "14");
  await user.click(await screen.findByRole("link", { name: "Jasmine tea at Warehouse" }));
  expect(await screen.findByRole("heading", { name: "Jasmine tea", level: 1 })).toBeInTheDocument();
  expect(api.get).toHaveBeenCalledWith("/inventory-intelligence/variants/12/demand",
    expect.objectContaining({ params: { horizon: 14, window: 30 }, headers: { "X-Location-Id": "8" } }));
  expect(await screen.findByRole("heading", { name: "Projected available inventory" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Historical and forecast demand" })).toBeInTheDocument();
  expect(screen.getByText("Purchase order #31")).toBeInTheDocument();
  await user.click(screen.getByRole("link", { name: "Back to forecasts" }));
  expect(screen.getByLabelText("Location")).toHaveValue("8");
  expect(screen.getByLabelText("Forecast horizon")).toHaveValue("14");
});

it("shows the default estimate and alternative models even without scored historical periods", async () => {
  await import("./VariantForecastDetail");
  const baseline = forecast.selected!;
  const alternative = { model: { method: "weighted_moving_average" as const }, dailyUnits: 4, horizonUnits: 120 };
  vi.mocked(api.get).mockImplementation(async (path) => ({
    data: { data: path.endsWith("/replenishment") ? projection : { ...demand, forecast: {
      ...forecast, comparisonForecasts: [baseline, alternative],
      backtest: { evaluation: { scoredFolds: 0 }, methods: [baseline, alternative].map(({ model }) => ({ model, evaluation: null })) },
    } } },
  }));
  const user = userEvent.setup();
  open("/inventory-intelligence/variants/12?branch=7");
  await user.click(await screen.findByText("Compare forecast models"));
  expect(screen.getByText("Statistical default")).toBeVisible();
  expect(screen.getByRole("row", { name: /Weighted moving average.*120/ })).toBeVisible();
  expect(screen.getByText("Historical accuracy needs a complete test period.")).toBeVisible();
});

it("keeps forecasts available to inventory readers without calling the purchasing endpoint", async () => {
  useSessionStore.setState({ permissions: ["reports.inventory.view"] });
  vi.mocked(api.post).mockResolvedValue({ data: { data: [{ variantId: 12, forecast, plan: null }] } });
  open();
  expect(await screen.findByRole("link", { name: "Jasmine tea at Flagship" })).toBeInTheDocument();
  expect(api.post).toHaveBeenCalledWith("/inventory-intelligence/forecast-summary", { variantIds: [12] }, expect.anything());
  expect(api.get).not.toHaveBeenCalledWith("/inventory-intelligence/variants/12/replenishment", expect.anything());
  expect(screen.queryByRole("columnheader", { name: "Order quantity" })).not.toBeInTheDocument();
  expect(screen.getByText(/require purchase viewing access/)).toBeInTheDocument();
});

it("keeps stock visible when a forecast fails and retries the failed page", async () => {
  const user = userEvent.setup();
  vi.mocked(api.post).mockRejectedValueOnce(new Error("Temporary failure"));
  open();
  expect(await screen.findByRole("alert")).toHaveTextContent("Forecasts could not load for 1 row.");
  expect(screen.getByRole("link", { name: "Jasmine tea at Flagship" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Retry forecasts" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
});

it("falls back to the single-variant endpoint when an older server has no summary route", async () => {
  vi.mocked(api.post).mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } });
  open();
  expect(await screen.findByRole("link", { name: "Jasmine tea at Flagship" })).toBeInTheDocument();
  expect(api.get).toHaveBeenCalledWith("/inventory-intelligence/variants/12/replenishment",
    expect.objectContaining({ headers: { "X-Location-Id": "7" } }));
});

it("does not download when the inventory export gate denies the current plan", async () => {
  const user = userEvent.setup();
  vi.mocked(api.head).mockRejectedValueOnce(new Error("Export is not included in this plan."));
  open();
  await screen.findByRole("link", { name: "Jasmine tea at Flagship" });
  await user.click(screen.getByRole("button", { name: "Export page CSV" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Export is not included in this plan.");
  expect(exportToCsv).not.toHaveBeenCalled();
});

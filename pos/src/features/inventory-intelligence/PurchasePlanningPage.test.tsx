import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import { getStockWorklist } from "@/features/inventory-health/inventoryHealth.api";
import PurchasePlanningPage from "./PurchasePlanningPage";
import { approveDraft, compareSuppliers, previewDraft, type SupplierComparison } from "./purchasePlanning.api";

vi.mock("@/api/axios", () => ({ default: {}, switchLocation: vi.fn() }));
vi.mock("@/features/inventory-health/inventoryHealth.api", async (original) => ({
  ...await original<typeof import("@/features/inventory-health/inventoryHealth.api")>(), getStockWorklist: vi.fn(),
}));
vi.mock("./purchasePlanning.api", async (original) => ({
  ...await original<typeof import("./purchasePlanning.api")>(),
  compareSuppliers: vi.fn(), previewDraft: vi.fn(), approveDraft: vi.fn(),
}));

const comparison: SupplierComparison = {
  currency: "BDT",
  variants: [{
    variantId: 14, name: "Tea carton", sku: "TEA-14", onHand: 8, forecastDemand: 30,
    unit: { label: "cartons", factor: 12, multiple: 1 }, recommendedSupplierId: 2,
    alternatives: [{
      supplierId: 2, supplierName: "Quick Wholesale", minimumOrderValue: null, targetOrderValue: null,
      unitPrice: 50, priceSource: "observed_quote", priceDate: "2026-12-08", receiptBaseCost: null, landedBaseCost: null,
      suggestedQuantity: 4, pendingUnits: 0, leadDays: 2, leadSource: "configured", onTimeRate: null, deliverySamples: 0,
      estimatedArrival: "2026-12-11", daysToStockout: 3, stockoutDate: "2026-12-11",
      stockoutBeforeReceipt: false, urgency: "high", reason: null,
    }],
  }],
  scenarios: [{
    name: "full", total: 200, remainingBudget: null, selected: [{ variantId: 14, supplierId: 2, quantity: 4, unitPrice: 50 }],
    deferredVariantIds: [], deferredStockoutRisks: 0,
  }],
};

beforeEach(() => {
  vi.resetAllMocks();
  useSessionStore.setState({
    businessId: 9, version: 2, activeLocationId: 7, permissions: ["*"],
    locations: [{ id: 7, name: "Main store", locationCode: null, locationType: "store", isDefault: true, status: "active" }],
  });
  vi.mocked(getStockWorklist).mockResolvedValue({
    asOf: "2026-12-09T00:00:00Z", timezone: "Asia/Dhaka", currency: "BDT", locationIds: [7],
    rows: [], total: 0, page: 1, limit: 12, canViewCost: true, categories: [], brands: [],
  });
  vi.mocked(compareSuppliers).mockResolvedValue(comparison);
  vi.mocked(previewDraft).mockResolvedValue({
    draftToken: "reviewed-token", expiresAt: new Date(Date.now() + 900_000).toISOString(), total: 180, remainingBudget: 120,
    groups: [{
      supplierId: 2, supplierName: "Quick Wholesale", total: 180, estimatedArrival: "2026-12-11",
      minimumOrderValue: null, targetOrderValue: null,
      items: [{
        variantId: 14, name: "Tea carton", sku: "TEA-14", onHand: 8, forecastDemand: 30, supplierId: 2,
        unit: { label: "cartons" }, suggestedQuantity: 4, quantity: 3, unitPrice: 60,
        orderBy: null, priceSource: "manual",
      }],
    }],
  });
  vi.mocked(approveDraft).mockResolvedValue({ replayed: false, purchases: [{ id: 42, purchaseOrderNumber: "PO-2026-000042" }] });
});

function renderPlanner() {
  return render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={["/inventory-intelligence/purchase-planning?variant=14&branch=7"]}>
      <PurchasePlanningPage />
    </MemoryRouter>
  </QueryClientProvider>);
}

it("compares, edits, reviews, then explicitly approves through the existing order handoff", async () => {
  const user = userEvent.setup();
  renderPlanner();
  await user.type(screen.getByLabelText("Purchase budget (BDT)"), "300");
  await user.click(screen.getByRole("button", { name: "Compare suppliers" }));
  await user.click(await screen.findByRole("button", { name: /Full replenishment/ }));
  expect(vi.mocked(compareSuppliers).mock.calls[0]?.slice(0, 2)).toEqual([7, { window: 30, horizon: 60, budget: 300, variantIds: [14] }]);
  await user.clear(screen.getByLabelText("Quantity for Tea carton"));
  await user.type(screen.getByLabelText("Quantity for Tea carton"), "3");
  await user.clear(screen.getByLabelText("Unit price for Tea carton"));
  await user.type(screen.getByLabelText("Unit price for Tea carton"), "60");
  await user.click(screen.getByRole("button", { name: "Review draft (1)" }));
  expect(await screen.findByRole("heading", { name: "Draft purchase orders" })).toBeInTheDocument();
  expect(vi.mocked(previewDraft).mock.calls[0]?.slice(0, 2)).toEqual([7, {
    window: 30, horizon: 60, budget: 300, lines: [{ variantId: 14, supplierId: 2, quantity: 3, unitPrice: 60 }],
  }]);
  expect(approveDraft).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Approve & create purchase orders" }));
  expect(await screen.findByRole("link", { name: "PO-2026-000042" })).toHaveAttribute("href", "/purchases-list?q=PO-2026-000042");
  expect(vi.mocked(approveDraft).mock.calls[0]?.slice(0, 2)).toEqual([7, "reviewed-token"]);
});

it("lets a reviewer prepare a plan without presenting an approval action", async () => {
  useSessionStore.setState({ permissions: ["reports.inventory.view", "purchases.view", "purchases.create"] });
  const user = userEvent.setup();
  renderPlanner();
  await user.click(screen.getByRole("button", { name: "Compare suppliers" }));
  await user.click(await screen.findByRole("button", { name: "Review draft (1)" }));
  expect(await screen.findByText("Approval requires purchase create and edit permissions.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Approve & create purchase orders" })).not.toBeInTheDocument();
});

it("shows an expired draft without allowing approval", async () => {
  vi.mocked(previewDraft).mockResolvedValueOnce({
    draftToken: "expired-token", expiresAt: new Date(Date.now() - 1_000).toISOString(),
    total: 200, remainingBudget: null, groups: [],
  });
  const user = userEvent.setup();
  renderPlanner();
  await user.click(screen.getByRole("button", { name: "Compare suppliers" }));
  await user.click(await screen.findByRole("button", { name: "Review draft (1)" }));
  expect(await screen.findByText("This draft expired. Review it again to approve.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Approve & create purchase orders" })).toBeDisabled();
  expect(approveDraft).not.toHaveBeenCalled();
});

it("passes sourcing constraints and shows why a supplier is excluded", async () => {
  const user = userEvent.setup();
  const variant = comparison.variants[0]!;
  vi.mocked(compareSuppliers).mockResolvedValueOnce({
    ...comparison,
    scenarios: [{ ...comparison.scenarios[0]!, selected: [], total: 0, deferredVariantIds: [14] }],
    variants: [{ ...variant, recommendedSupplierId: null,
      alternatives: [{ ...variant.alternatives[0]!, suggestedQuantity: null,
        exclusions: ["supplier_location_restricted"], availabilityRecent: false }],
      demandSignal: { requests: 2, requestedUnits: 7, interestedRequests: 1 } }],
  });
  renderPlanner();
  await user.selectOptions(screen.getByLabelText("Ranking priority"), "reliability");
  await user.type(screen.getByLabelText("Required delivery by"), "2026-12-20");
  await user.type(screen.getByLabelText("Safety stock per variant (base units)"), "10");
  await user.click(screen.getByLabelText("Require availability recorded in the past 7 days"));
  await user.click(screen.getByRole("button", { name: "Compare suppliers" }));
  expect(await screen.findByText("Supplier does not serve this location.")).toBeInTheDocument();
  expect(screen.getByText(/2 customer requests/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Choose" })).toBeDisabled();
  expect(vi.mocked(compareSuppliers).mock.calls[0]?.slice(0, 2)).toEqual([7, {
    variantIds: [14], window: 30, horizon: 60, budget: null, priority: "reliability", deliveryDeadline: "2026-12-20",
    requireAvailable: true, safetyUnits: 10,
  }]);
});

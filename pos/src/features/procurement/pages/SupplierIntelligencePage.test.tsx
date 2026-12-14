import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import { SupplierIntelligencePage } from "./SupplierIntelligencePage";

const api = vi.hoisted(() => ({ savings: vi.fn(), baselineOptions: vi.fn(), approveBaseline: vi.fn(), opportunities: vi.fn(), negotiation: vi.fn() }));
vi.mock("../api/procurementIntelligence.api", () => ({ intelligenceApi: api }));

const period = { from: "2026-10-01", to: "2026-12-10", today: "2026-12-10", currency: "BDT" };

beforeEach(() => {
  vi.resetAllMocks();
  useSessionStore.setState({ businessId: 1, activeLocationId: 2, activeLocationName: "Branch 2", permissions: ["purchases.view", "purchases.edit"] });
  api.savings.mockResolvedValue({ period, summary: { total: 0, approved: "0.00", realized: "0.00", realizedLines: 0 }, rows: [], page: 1, limit: 25 });
  api.baselineOptions.mockResolvedValue({
    eligible: true, target: { purchaseId: 8, itemId: 10, orderNumber: "PO-8", variantName: "Notebook", quantity: "100.000",
      currency: "BDT", plannedAmount: "18500.00" },
    options: [{ itemId: 11, orderNumber: "PO-4", supplierName: "Historic supplier", amount: "20000.00", currency: "BDT", receivedOn: "2026-11-15" }],
  });
  api.approveBaseline.mockResolvedValue({ id: 3, replayed: false });
});
afterEach(() => { cleanup(); useSessionStore.getState().clearSession(); });

function show(url: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={[url]}><SupplierIntelligencePage /></MemoryRouter>
  </QueryClientProvider>);
}

it("shows dated receipt coverage and flags the limits of supplier comparisons", async () => {
  api.negotiation.mockResolvedValue({ period, supplierId: 8, supplierName: "Notebook Supply", scores: [],
    spend: { netPurchases: "200", orders: 1 }, scenario: { reductionPercent: 2, savings: "4" },
    delivery: { eligibleCompleted: 1, onTimeRate: 100, otifRate: 100 },
    quality: { receipts: 1, reviewedReceipts: 0, meanVariantDefectRate: null },
    variants: [{ variantId: 11, name: "Notebook", sku: "N1", quantity: 100, returns: 0, unitPrice: "2",
      dated: 75, shelfDays: 17, expiredOnArrival: 0, shortDated: 25, rejected: 3 }] });
  show("/suppliers/intelligence?view=negotiation&supplierId=8");
  expect(await screen.findByText("Notebook (N1)")).toBeVisible();
  expect(screen.getByText("75")).toBeVisible();
  expect(screen.getByText("17")).toBeVisible();
  expect(screen.getByText(/do not change supplier scores/)).toBeVisible();
});

it("reviews a purchase baseline before submitting the explicit approval", async () => {
  const user = userEvent.setup();
  show("/suppliers/intelligence?view=savings&purchaseId=8");
  await screen.findByText("PO-8");
  expect(api.baselineOptions).toHaveBeenCalledWith(8);
  expect(api.approveBaseline).not.toHaveBeenCalled();
  await user.selectOptions(screen.getByLabelText("Historical order"), "11");
  await user.type(screen.getByLabelText("Approval reason"), "Reviewed acquisition evidence");
  await user.click(screen.getByRole("button", { name: "Approve baseline" }));
  expect(await screen.findByText(/Baseline approved/)).toBeInTheDocument();
  expect(api.approveBaseline).toHaveBeenCalledWith({
    purchaseId: 8, sourceItemId: 11, baselineAmount: "20000.00", plannedAmount: "18500.00",
    category: "negotiated_price", reason: "Reviewed acquisition evidence", approve: true,
  });
});

it("rechecks the basket from an alert link and keeps estimates separate from approvals", async () => {
  api.opportunities.mockResolvedValue({ currency: "BDT", today: period.today, currentSupplierId: 3, variants: [], suppliers: [] });
  show("/suppliers/intelligence?view=opportunities&current=3&basket=7%3A100%2C8%3A20&requiredBy=2026-12-20");
  expect(await screen.findByRole("heading", { name: "Potential savings and consolidation" })).toBeInTheDocument();
  expect(api.opportunities).toHaveBeenCalledWith({ currentSupplierId: 3, requiredBy: "2026-12-20",
    lines: [{ variantId: 7, quantity: 100 }, { variantId: 8, quantity: 20 }] });
  expect(api.approveBaseline).not.toHaveBeenCalled();
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore } from "@/auth/sessionStore";
import type { Offer, QuotedTerms, RfqDetail } from "../api/supplierQuotation.api";
import { SupplierQuotationsPage } from "./SupplierQuotationsPage";

const api = vi.hoisted(() => ({ detail: vi.fn(), prepare: vi.fn(), approve: vi.fn() }));
vi.mock("../api/supplierQuotation.api", () => ({ quotationApi: api }));
vi.mock("@/features/purchases/components/details/PurchaseDetailsDrawer", () => ({
  PurchaseDetailsDrawer: ({ purchaseId }: { purchaseId: number }) => <div>Opened purchase {purchaseId}</div>,
}));

const terms: QuotedTerms = {
  reference: "BOX-2", quotedOn: "2026-12-09", validThrough: "2026-12-12",
  expectedDeliveryDate: "2026-12-20", paymentTerms: "Net 30", documentUrl: null, notes: null,
  orderDiscount: 0, orderTax: 0, recoverableOrderTax: 0, shipping: 20,
  items: [{ variantId: 3, label: "Notebook", quantity: 2, uomConversionId: 4, unitName: "Box", baseQuantity: 24,
    unitPrice: 100, appliedUnitPrice: 100, discount: 0, tax: 0, recoverableTax: 0, tiers: [] }],
};
const accepted: Offer = {
  id: 9, supplierId: 7, supplierName: "Packaging supplier", version: 2, status: "accepted",
  draftPreparedAt: null, purchaseId: null, terms, scorecard: null, comparable: true, canRevise: false,
  summary: { payable: 220, estimatedLandedCost: 220, recoverableTax: 0, basketMatches: true },
};
const detail: RfqDetail = {
  request: { id: 1, title: "Weekly notebooks", currency: "BDT", createdAt: "2026-12-09T08:00:00Z", notes: null,
    items: [{ variantId: 3, label: "Notebook", baseUnit: "Piece", quantity: 24 }] },
  offers: [accepted, { ...accepted, id: 10, supplierId: 8, supplierName: "Expired supplier", status: "expired", comparable: false }],
  today: "2026-12-10", comparison: [accepted.id], currencyChanged: false,
};

function show(permissions: string[]) {
  useSessionStore.setState({ businessId: 1, activeLocationId: 2, permissions });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={["/procurement/quotation-requests/1"]}>
      <Routes><Route path="/procurement/quotation-requests/:requestId?" element={<SupplierQuotationsPage />} /></Routes>
    </MemoryRouter>
  </QueryClientProvider>);
}

describe("Supplier quotations page", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.detail.mockResolvedValue(detail);
  });

  afterEach(() => {
    cleanup();
    useSessionStore.getState().clearSession();
  });

  it("shows expired offers in history context while omitting them from current comparison and buyer actions", async () => {
    show(["purchases.view"]);
    await screen.findByRole("heading", { name: "Packaging supplier" });
    const [table] = screen.getAllByRole("table");
    expect(within(table!).getByText("Packaging supplier")).toBeInTheDocument();
    expect(within(table!).queryByText("Expired supplier")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Expired supplier" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Prepare purchase draft" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve and create purchase order" })).not.toBeInTheDocument();
  });

  it("requires a separate explicit approval after displaying the prepared draft", async () => {
    const user = userEvent.setup();
    api.prepare.mockResolvedValue({ version: 2, terms, total: 220 });
    api.approve.mockResolvedValue({ purchase: { id: 42, purchaseOrderNumber: "PO-42" } });
    show(["purchases.view", "purchases.create", "purchases.edit"]);

    await user.click(await screen.findByRole("button", { name: "Prepare purchase draft" }));
    expect(api.prepare).toHaveBeenCalledWith(9, 2);
    expect(api.approve).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Purchase draft from quote v2" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve and create purchase order" }));
    expect(api.approve).toHaveBeenCalledWith(9, 2);
    expect(await screen.findByText("Opened purchase 42")).toBeInTheDocument();
  });
});

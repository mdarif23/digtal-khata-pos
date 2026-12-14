import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { WebsiteExchanges } from "./WebsiteExchanges";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/api/axios", () => ({ default: api }));
vi.mock("@/auth/sessionStore", () => ({ useSessionStore: () => 7 }));
const settle = vi.hoisted(() => vi.fn());
vi.mock("@/features/pos/sales.api", () => ({ createExchangeApi: settle }));
vi.mock("@/features/pos/quote.api", () => ({ quoteSaleApi: async () => ({ finalTotal: 250 }) }));
vi.mock("@/features/pos/stores/useSalesStore", () => ({ refreshStockAfterTransaction: vi.fn() }));
vi.mock("@/features/pos/hooks/useSales", () => ({ saleKeys: { list: () => ["sales"] } }));
vi.mock("@/features/products/hooks/useProducts", () => ({ useProductsQuery: () => ({ data: [] }) }));
vi.mock("@/features/barcodes/scanning/useBarcodeScanner", () => ({
  useBarcodeScanner: () => ({ state: { last: null } }),
}));
vi.mock("@/features/cashRegisters/components/ManagerApprovalDialog", () => ({
  ManagerApprovalDialog: () => null,
}));
vi.mock("@/components/ui/toast", () => ({ toast: { add: vi.fn() } }));
const request = {
  websiteExchangeId: "request-1",
  reason: "damaged",
  status: "requested",
  returns: [{ saleItemId: 8 }],
  replacements: [{ variantId: 12, name: "Green shirt", quantity: 1, unitPrice: 250 }],
};
const refresh = vi.fn();
function show(returnedQuantity = 0) {
  api.get.mockResolvedValue({ data: { data: [request] } });
  const order = {
    id: 42,
    invoiceNumber: "INV-42",
    finalTotal: 210,
    items: [
      {
        id: 8,
        quantity: 1,
        sku: "RED",
        productName: "Red shirt",
        variantId: 2,
        returnedQuantity,
        sellingPrice: 210,
        lineTotal: 210,
      },
    ],
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WebsiteExchanges order={order} refresh={refresh} />
    </QueryClientProvider>,
  );
}
it("opens the requested invoice and replacements for review", async () => {
  show();
  expect(await screen.findByText("Return · Red shirt × 1")).toBeVisible();
  expect(screen.getByText("Replace with · Green shirt × 1")).toBeVisible();
  await userEvent.click(screen.getByText("Review exchange"));
  settle.mockResolvedValue({ sale: { invoiceNumber: "EX-42" }, difference: 40 });
  const submit = await screen.findByText("Record exchange");
  expect(screen.queryByText("Restock")).toBeNull();
  expect(screen.getByRole("checkbox")).toBeDisabled();
  await waitFor(() => expect(submit).toBeEnabled(), { timeout: 4000 });
  await userEvent.click(submit);
  await waitFor(() =>
    expect(settle).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        websiteExchangeId: "request-1",
        idempotencyKey: "request-1",
        reason: "damaged",
        disposition: "inspection",
        returns: [{ saleItemId: 8 }],
        replacements: [{ variantId: 12, quantity: 1 }],
        additionalPayments: [{ method: "cash", amount: 40, reference: null }],
      }),
    ),
  );
});
it("blocks an already returned line and records a reason for declining", async () => {
  refresh.mockClear();
  show(1);
  expect(await screen.findByText("Review exchange")).toBeDisabled();
  await userEvent.click(screen.getByText("Decline request"));
  expect(screen.getByText("Confirm decline")).toBeDisabled();
  await userEvent.type(screen.getByLabelText("Reason for declining"), "Already returned");
  await userEvent.click(screen.getByText("Confirm decline"));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(api.post).toHaveBeenCalledWith("/businesses/7/orders/42/exchanges/request-1/decline", {
    reason: "Already returned",
  });
});

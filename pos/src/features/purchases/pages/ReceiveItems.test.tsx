import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, it, vi } from "vitest";
import axios from "@/api/axios";
import { ReceiveItems } from "./ReceiveItems";

vi.mock("@/api/axios", () => ({ default: { get: vi.fn() }, getActiveBusinessId: () => 1, getActiveLocationId: () => 2 }));

it.each([0, 149.05])("updates Maximum payable from ৳%s to the entered cost", async (orderCost) => {
  vi.mocked(axios.get).mockImplementation(async (url) => {
    if (url === "/purchases") {
      return {
        data: {
          allPurchases: [{
            id: 6,
            purchaseOrderNumber: "PO-2026-000006",
            purchaseDate: "2026-12-12",
            status: "ordered",
            paymentStatus: "unpaid",
            subtotal: orderCost,
            totalAmount: orderCost,
            paidAmount: 0,
            dueAmount: orderCost,
          }],
        },
      };
    }
    if (url === "/purchases/items") {
      return {
        data: [{
          id: 9,
          purchaseId: 6,
          variantId: 10,
          productName: "Notebook",
          quantity: 1,
          receivedQuantity: 0,
          unitCost: orderCost,
          trackingType: "none",
        }],
      };
    }
    return { data: { data: { discrepancies: [], receivingRecords: [] } } };
  });

  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/receive-items/6"]}>
        <Routes>
          <Route path="/receive-items/:id" element={<ReceiveItems />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const unitCost = await screen.findByRole("spinbutton", { name: "Notebook unit cost" });
  expect(screen.getByText(`Maximum payable: ৳${orderCost.toFixed(2)}`)).toBeInTheDocument();
  for (const endpoint of ["/purchases", "/purchases/items"]) {
    expect(axios.get).toHaveBeenCalledWith(endpoint, { params: { purchaseId: 6 } });
  }
  fireEvent.change(unitCost, { target: { value: "200" } });
  expect(screen.getByText("Maximum payable: ৳200.00")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Pay full balance" }));
  expect(screen.getByRole("spinbutton", { name: /payment amount/i })).toHaveValue(200);
});

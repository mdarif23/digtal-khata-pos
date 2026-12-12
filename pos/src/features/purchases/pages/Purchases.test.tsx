import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { PurchasesOrder } from "./Purchases";

vi.mock("@/features/products/hooks/useProducts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/features/products/hooks/useProducts.js")>(),
  useProductsQuery: () => ({
    data: [{
      id: 1,
      name: "Notebook",
      status: "active",
      trackingType: "none",
      hasVariants: false,
      variants: [{
        id: 11,
        sku: "NOTEBOOK",
        isDefault: true,
        status: "active",
        quantity: 10,
        alertQuantity: 0,
        purchaseCost: 150.62,
        lastPurchasePrice: 200,
      }],
    }],
  }),
}));
vi.mock("@/features/products/hooks/useProductOptions.js", () => ({
  useProductSelectOptionsQuery: () => ({ data: undefined }),
}));
vi.mock("../hooks/usePurchaseUnits", async (importOriginal) => ({
  ...await importOriginal<typeof import("../hooks/usePurchaseUnits")>(),
  fetchPurchaseUnits: async () => null,
  usePurchaseUnits: () => ({ data: undefined }),
}));

it("shows the latest receipt price on both the product card and the purchase line", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PurchasesOrder />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const card = screen.getByRole("button", { name: /Notebook.*৳200\.00/ });
  fireEvent.click(card);
  expect(await screen.findByRole("spinbutton", { name: "Notebook unit cost" }))
    .toHaveValue(200);
});

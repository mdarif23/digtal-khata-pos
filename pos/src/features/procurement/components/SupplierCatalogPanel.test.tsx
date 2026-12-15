import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fetchSupplierCatalog, findCatalogVariants, saveSupplierProduct } from "../api/supplierCatalog.api";
import { SupplierCatalogPanel } from "./SupplierCatalogPanel";

vi.mock("../api/supplierCatalog.api", () => ({
  fetchSupplierCatalog: vi.fn(),
  findCatalogVariants: vi.fn(),
  saveSupplierProduct: vi.fn(),
}));

vi.mock("@/features/purchases/hooks/usePurchaseUnits", () => ({
  usePurchaseUnits: () => ({ data: { units: [
    { uomConversionId: null, unitName: "Piece", conversionFactor: 1 },
    { uomConversionId: 42, unitName: "Box", conversionFactor: 12 },
  ] } }),
}));

describe("Supplier catalog panel", () => {
  it("links an existing variant with a quoted packaging unit", async () => {
    vi.mocked(fetchSupplierCatalog).mockResolvedValue({
      entries: [], terms: null, currency: "BDT", hasNextPage: false,
      preferences: [], servesCurrentLocation: false,
    });
    vi.mocked(findCatalogVariants).mockResolvedValue([{ variantId: 12, productName: "Notebook", sku: "NB" }]);
    vi.mocked(saveSupplierProduct).mockResolvedValue(undefined);
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={queryClient}>
      <SupplierCatalogPanel supplierId={7} canEdit />
    </QueryClientProvider>);

    await user.click(screen.getByText("Supplier catalog"));
    await user.click(await screen.findByRole("button", { name: "Link product variant" }));
    await user.type(screen.getByLabelText("Product name or SKU"), "Notebook");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.selectOptions(await screen.findByLabelText("Matching variant"), "12");
    await user.selectOptions(screen.getByLabelText("Additional purchase unit"), "42");
    await user.click(screen.getByRole("button", { name: "Add unit" }));
    await user.click(screen.getByRole("button", { name: "Remove Piece" }));
    await user.type(screen.getByLabelText(/Quoted price per Box/), "1080");
    await user.type(screen.getByLabelText("Quote date"), "2026-11-01");
    await user.click(screen.getByRole("button", { name: "Add price tier" }));
    await user.type(screen.getByLabelText("From quantity (Box)"), "10");
    await user.type(screen.getByLabelText("Tier price per Box"), "1000");
    await user.click(screen.getByRole("button", { name: "Save catalog entry" }));

    await waitFor(() => expect(saveSupplierProduct).toHaveBeenCalledWith(7, 12, expect.objectContaining({
      offers: [expect.objectContaining({ uomConversionId: 42, quotedPrice: 1080, quotedOn: "2026-11-01",
        priceTiers: [{ minimumQuantity: 10, unitPrice: 1000 }] })],
    }), true));
  });
});

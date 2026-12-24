import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { compareSupplierOffers } from "../api/supplierComparison.api";
import { SupplierComparisonPanel } from "./SupplierComparisonPanel";

vi.mock("../api/supplierComparison.api", () => ({ compareSupplierOffers: vi.fn() }));

describe("Supplier comparison panel", () => {
  it("compares the entered base quantity and labels estimated and posted costs", async () => {
    vi.mocked(compareSupplierOffers).mockResolvedValue({
      currency: "BDT", method: "value", lowestEstimatedTotal: 10100,
      variants: [{ variantId: 7, name: "Notebook", sku: "NB", unit: "Piece" }],
      suppliers: [{
        supplierId: 2, supplierName: "Supplier B", eligible: true, issues: [], notes: [],
        merchandise: 9800, deliveryFee: 300, estimatedLandedTotal: 10100,
        lines: [{
          variantId: 7, quantity: 100, availability: "unknown", availabilityCheckedOn: null, preferred: false, leadTimeDays: null,
          allocatedCharges: 300, estimatedLandedUnitCost: 101, issues: [], selectedOfferId: 8,
          historical: { receivedOn: "2026-11-01", currency: "BDT", actualUnitCost: 99, landedUnitCost: 102, landedStatus: "posted" },
          offers: [{ offerId: 8, unitName: "Piece", enteredQuantity: 100, orderBaseQuantity: 100, unitPrice: 98,
            quoteCurrency: "BDT", validThrough: null, tierMinimum: 100, issues: [], notes: [] }],
        }],
      }],
    });
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}>
      <SupplierComparisonPanel variant={{ variantId: 7, productName: "Notebook", sku: "NB" }} />
    </QueryClientProvider>);
    const quantity = screen.getByRole("spinbutton", { name: /Quantity for Notebook/ });
    await user.clear(quantity);
    await user.type(quantity, "100");
    await user.click(screen.getByRole("button", { name: "Compare suppliers" }));

    expect(await screen.findByText("Lowest estimated landed cost")).toBeInTheDocument();
    expect(compareSupplierOffers).toHaveBeenCalledWith([{ variantId: 7, quantity: 100 }], "value");
    expect(screen.getByText(/Tier from 100/)).toBeInTheDocument();
    expect(screen.getByText(/Historical landed.*Posted/)).toBeInTheDocument();
    expect(screen.getByText(/Estimated landed per base unit/)).toBeInTheDocument();
  });
});

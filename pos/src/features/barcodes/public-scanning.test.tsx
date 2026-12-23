import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ProductType } from "@/features/products/public/catalog-types.js";
import { createCatalogLookup, getScannedUnit } from "./public/catalog-lookup.js";
import { type LookupResponse, useBarcodeScanner } from "./public/scanner.js";
import { BarcodeScannerInput } from "./public/scanner-input.js";

const remote = vi.hoisted(() => vi.fn<(code: string) => Promise<LookupResponse>>());
vi.mock("./barcode.api.js", () => ({ lookupBarcodeApi: remote }));

it("matches the current catalog before requesting a server alias and retains its sell unit", async () => {
  const product: ProductType = {
    id: 4, name: "Tea", hasVariants: false, categoryId: null, brandId: null, unitId: 1,
    description: "", productType: "physical", trackingType: "none", supplierId: null,
    status: "active", imageUrl: null, imageFile: null, source: "opening",
    variants: [{
      id: 8, sku: "TEA-8", barcode: "TEA-A", sellingPrice: 25, quantity: 12,
      purchasePrice: 14, purchaseCost: 14, alertQuantity: 2, isDefault: true,
      status: "active", imageUrl: null, imageFile: null, batchNumber: "", expiryDate: null,
    }],
  };
  let rows = [product];
  const lookup = createCatalogLookup(() => rows);
  const local = await lookup("  tea-a  ");
  expect(local).toMatchObject({ matchType: "primary", productId: 4, variantId: 8, purchaseCost: null });
  expect(await lookup(" tea-8 ")).toEqual(local);
  expect(remote).not.toHaveBeenCalled();
  if (local.matchType !== "primary") throw new Error("Expected a catalog match");
  expect(getScannedUnit(local)).toBeNull();

  const unit = {
    conversionId: 12, unitId: 3, unitName: "Box", unitAbbreviation: "bx",
    conversionFactor: 6, salePrice: 140,
  };
  const alias = { ...local, matchType: "alias" as const, unit };
  remote.mockResolvedValueOnce(alias);
  rows = [];
  const found = await lookup("  TEA-A  ");
  expect(remote).toHaveBeenCalledExactlyOnceWith("TEA-A");
  if (found.matchType !== "alias") throw new Error("Expected an alias match");
  expect(getScannedUnit(found)).toEqual(unit);
});

it("leaves editable fields alone and submits a focused scan only once without submitting its form", async () => {
  const lookup = vi.fn(async () => ({ matchType: "not_found" as const }));
  const submit = vi.fn();
  function Register() {
    const { scanner } = useBarcodeScanner({ capture: "window", lookup, dedupeMs: 0 });
    return (
      <form onSubmit={submit}>
        <input aria-label="Customer" />
        <BarcodeScannerInput aria-label="Scan" scanner={scanner} />
      </form>
    );
  }
  render(<Register />);
  const customer = screen.getByLabelText("Customer");
  customer.focus();
  for (const key of [..."1234567890123", "Enter"]) {
    expect(fireEvent.keyDown(customer, { key })).toBe(true);
  }
  expect(customer).toHaveFocus();
  const input = screen.getByLabelText("Scan");
  input.focus();
  fireEvent.change(input, { target: { value: "  TEA-A  " } });
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
  await waitFor(() => expect(lookup).toHaveBeenCalledExactlyOnceWith("TEA-A"));
  expect(submit).not.toHaveBeenCalled();
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
});

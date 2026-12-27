import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { queryClient } from "@/lib/queryClient";
import { ProductCard } from "@/components/common/ProductCard";
import { ShowVariants } from "@/components/common/ShowVariants";
import { productCatalogActions, productKeys, readProductsCache } from "@/features/products/public/catalog.js";
import { useCartStore, resumeHeldItems } from "../../../stores/useCartStore.js";
import { addCatalogItem } from "../../../addCatalogItem.js";
import { SpeedKeyGrid } from "../../../speedKeys/SpeedKeyGrid.js";
import { currentCartQuantities } from "../../../public/cart-quantities.js";
import type { ProductType } from "@/features/products/public/catalog-types";

const mocks = vi.hoisted(() => ({
  check: vi.fn(), batches: vi.fn(), get: vi.fn(), lookup: vi.fn(), toast: vi.fn(),
}));
vi.mock("@/components/ui/toast", () => ({ toast: { add: mocks.toast } }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" } }) }));
vi.mock("@/features/products/public/register-catalog.js", () => ({ findCatalogVariant: mocks.lookup }));
vi.mock("@/api/axios.js", () => ({
  default: { get: mocks.get }, getActiveBusinessId: () => 4, getActiveLocationId: () => 3,
}));
vi.mock("@/features/products/public/selection-query.js", () => ({ useProductSelectOptionsQuery: () => ({}) }));
vi.mock("../../../offline/cartPersistence.js", () => ({
  persistCartDebounced: vi.fn(), loadPersistedCart: vi.fn(), cancelDraftSave: vi.fn(),
}));
vi.mock("../../../offline/allocations.js", () => ({ checkAllowance: mocks.check }));
vi.mock("../../../offline/catalog.js", () => ({ readVariantBatches: mocks.batches }));
vi.mock("../../../offline/offlineStore.js", () => ({
  useOfflineStore: { getState: () => ({ online: false, offlineMode: true }) },
}));

const product = (id: number, quantity: number) => ({
  id, name: "Item " + id, hasVariants: false, trackingType: "none",
  variants: [{ id, quantity, alertQuantity: 1, sellingPrice: 120, isDefault: true }],
}) as ProductType;
const available = () => readProductsCache()[0]?.variants[0]?.quantity;
const store = useCartStore.getState;

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.setQueryData([...productKeys.catalog(), "register"], {
    data: [product(7, 2), product(8, 1)], fromCache: false,
  });
});
afterEach(() => {
  cleanup();
  store().resetCart();
  queryClient.clear();
});

it("reserves resumed lines exactly once, blocks the third unit, then restores only two on clear", async () => {
  expect(productCatalogActions.tryTakeVariantStock(7, 1)).toBe(true);
  store().addToCart(product(7, 2));
  store().resetCart({ restoreStock: true });
  expect(available()).toBe(2);
  const { lines } = await resumeHeldItems([{ variantId: 7, quantity: 1, productName: "Rice" }]);
  await store().addHoldItemsToCart(lines, async () => {
    expect(store().cart).toEqual([]);
    expect(currentCartQuantities().get(7)).toBe(1);
  });
  expect(available()).toBe(1);
  expect(productCatalogActions.tryTakeVariantStock(7, 1)).toBe(true);
  store().addCartQuantity(7);
  expect(productCatalogActions.tryTakeVariantStock(7, 1)).toBe(false);
  expect(store().cart[0]?.quantity).toBe(2);
  store().resetCart({ restoreStock: true });
  expect(available()).toBe(2);
});

it("keeps a short hold on the server and rolls back all reservations if another till claims it", async () => {
  const claim = vi.fn().mockRejectedValue(Error("Already retrieved"));
  const pack = { ...product(7, 2), conversionFactor: 2, quantity: 1 };
  const short = { ...product(8, 1), quantity: 2 };
  await expect(store().addHoldItemsToCart([pack, short], claim)).rejects.toThrow(/Not enough stock/);
  await expect(store().addHoldItemsToCart([pack, { ...product(7, 2), quantity: 1 }], claim)).rejects.toThrow(/Not enough stock/);
  expect(claim).not.toHaveBeenCalled();
  expect(available()).toBe(2);
  await expect(store().addHoldItemsToCart([pack], claim)).rejects.toThrow(/Already retrieved/);
  expect(available()).toBe(2);
  expect(store().cart).toEqual([]);
  expect(store().pendingHold).toBeNull();
});

it("labels a full cart separately from out-of-stock inventory and leaves purchasing unaffected", () => {
  const rice = product(7, 0);
  useCartStore.setState({ cart: [{ ...rice, quantity: 1, conversionFactor: 4 }] });
  const props = { product: rice, defaultVariant: rice.variants[0]!, handleAdd: vi.fn() };
  const { rerender } = render(<ProductCard type="sale" {...props} />);
  expect(screen.getByText("All in cart")).toBeVisible();
  expect(screen.getByText("4 in cart · 0 available")).toBeVisible();
  expect(screen.queryByText("Out of stock")).toBeNull();
  rerender(<ProductCard type="purchase" {...props} />);
  expect(screen.getByText("0 in stock")).toBeVisible();
});

it("uses the register's offline state without a network request and checks allowance including previous lines", async () => {
  mocks.check.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: false, reason: "Allowance reached" });
  expect(await addCatalogItem(product(7, 2))).toBe(true);
  expect(await addCatalogItem(product(7, 2))).toEqual({ error: "Allowance reached" });
  expect(mocks.get).not.toHaveBeenCalled();
  expect(mocks.check).toHaveBeenLastCalledWith(7, 2);
  expect(available()).toBe(1);
  expect(store().cart[0]?.quantity).toBe(1);
});

it("prevents simultaneous offline clicks from spending the same remaining allowance", async () => {
  mocks.check.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: true });
  const item = product(7, 2);
  const results = await Promise.all([addCatalogItem(item), addCatalogItem(item)]);
  expect(results).toEqual([true, { error: expect.stringMatching(/Cart changed/) }]);
  expect(available()).toBe(1);
  expect(store().cart[0]?.quantity).toBe(1);
});

it("shows a failed batch read on the card without changing stock", async () => {
  mocks.batches.mockRejectedValueOnce(new Error("Unavailable"));
  const batch = { ...product(7, 2), trackingType: "batch" as const };
  render(<ProductCard product={batch} defaultVariant={batch.variants[0]!} type="sale" handleAdd={addCatalogItem} />);
  await userEvent.click(screen.getByRole("button"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not read offline stock");
  expect(available()).toBe(2);
  expect(store().cart).toHaveLength(0);
});

it("checks offline speed keys against the same allowance and explains a denial", async () => {
  mocks.get.mockResolvedValueOnce({ data: { data: [{ variantId: 7, label: "Rice", color: "blue", sortOrder: 0 }] } });
  mocks.lookup.mockResolvedValue(product(7, 2));
  mocks.check.mockResolvedValueOnce({ allowed: true })
    .mockResolvedValueOnce({ allowed: false, reason: "No more offline units" });
  render(<QueryClientProvider client={queryClient}><SpeedKeyGrid /></QueryClientProvider>);
  const key = await screen.findByRole("button", { name: "Rice" });
  await userEvent.click(key);
  await waitFor(() => expect(store().cart[0]?.quantity).toBe(1));
  await userEvent.click(key);
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "No more offline units" })));
  expect(mocks.check).toHaveBeenLastCalledWith(7, 2);
  expect(available()).toBe(1);
  expect(store().cart[0]?.quantity).toBe(1);
});

it("assigns a scanned offline pack its batch and keeps a later manual selection", async () => {
  const batch = { ...product(7, 4), trackingType: "batch" as const };
  queryClient.setQueryData([...productKeys.catalog(), "register"], { data: [batch], fromCache: true });
  const scan = { unit: { uomConversionId: 13, unitName: "Pair", unitAbbreviation: null, conversionFactor: 2, salePrice: 220 }, enteredQuantity: 1 };
  const choices = [{ id: 33, batchNumber: "First" }, { id: 34, batchNumber: "Chosen" }];
  mocks.batches.mockResolvedValueOnce(choices).mockResolvedValueOnce(choices);
  mocks.check.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: true });
  expect(await addCatalogItem(batch, scan)).toBe(true);
  expect(store().cart[0]).toMatchObject({ batchId: 33, quantity: 1, uomConversionId: 13 });
  store().setLineBatch(7, { id: 34, batchNumber: "Chosen", batchScan: "CODE" }, 13);
  expect(await addCatalogItem(batch, scan)).toBe(true);
  expect(mocks.check).toHaveBeenLastCalledWith(7, 4);
  expect(store().cart[0]).toMatchObject({ batchId: 34, batchScan: "CODE", quantity: 2 });
  expect(available()).toBe(0);
});

it("reserves only the scanned weight and leaves the balance for the next sale", async () => {
  mocks.check.mockResolvedValueOnce({ allowed: true });
  expect(await addCatalogItem(product(7, 2), { unit: null, enteredQuantity: 0.25 })).toBe(true);
  expect(mocks.check).toHaveBeenCalledWith(7, 0.25);
  expect(available()).toBe(1.75);
  expect(store().cart[0]?.quantity).toBe(0.25);
});

it("keeps an offline denial visible inside the options dialog", async () => {
  mocks.check.mockResolvedValueOnce({ allowed: false, reason: "No offline allowance" });
  const shirt = product(8, 1);
  shirt.hasVariants = true;
  shirt.variants[0]!.options = [{ typeName: "Size", value: "Small" }] as typeof shirt.variants[0]["options"];
  render(<ShowVariants product={shirt} defaultVariant={shirt.variants[0]!} type="sale" handleAdd={addCatalogItem} />);
  const user = userEvent.setup();
  await user.click(screen.getByText(shirt.name));
  await user.click(await screen.findByText("Small"));
  await user.click(screen.getByRole("button", { name: "Add to cart" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("No offline allowance");
  expect(store().cart).toHaveLength(0);
});

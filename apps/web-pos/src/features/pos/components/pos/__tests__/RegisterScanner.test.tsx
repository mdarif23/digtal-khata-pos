import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProductType } from "@/features/products/public/catalog-types";
import { queryClient } from "@/lib/queryClient";
import { productKeys, readProductsCache } from "@/features/products/public/catalog.js";
import { useCartStore } from "../../../stores/useCartStore.js";
import { emitHotkey } from "../../../hotkeys/hotkeyBus.js";
import { ProductList } from "../ProductList.js";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), find: vi.fn(), allowance: vi.fn() }));
vi.mock("@/api/axios.js", () => ({
  default: { get: async () => ({ data: { data: {} } }) },
  getActiveBusinessId: () => 4, getActiveLocationId: () => 3,
}));
vi.mock("@/components/ui/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("@/features/products/public/selection-query.js", () => ({ useProductSelectOptionsQuery: () => ({}) }));
vi.mock("@/features/products/public/register-catalog.js", () => ({
  useCatalogPage: () => ({ data: [] }),
  findCatalogVariant: mocks.find, lookupRegisterBarcode: mocks.lookup,
}));
vi.mock("../../../offline/cartPersistence.js", () => ({
  persistCartDebounced: vi.fn(), loadPersistedCart: vi.fn(), cancelDraftSave: vi.fn(),
}));
vi.mock("../../../offline/allocations.js", () => ({ checkAllowance: mocks.allowance }));
vi.mock("../../../offline/offlineStore.js", () => ({
  useOfflineStore: { getState: () => ({ online: false, offlineMode: true }) },
}));
vi.mock("../WindowsRecovery.js", () => ({ WindowsStockAge: () => null }));
vi.mock("../SerialPickerDialog.js", () => ({ SerialPickerDialog: () => null }));

const barcode = "50381234";
const product = {
  id: 7, name: "Sample item", hasVariants: false, trackingType: "none",
  variants: [{ id: 71, sku: "SKU-71", barcode, quantity: 3, sellingPrice: 100, isDefault: true }],
} as ProductType;
const match = { matchType: "primary", productId: 7, variantId: 71, productName: product.name };
const register = (enabled = true) => <MemoryRouter><ProductList scannerEnabled={enabled} /></MemoryRouter>;
const cart = () => useCartStore.getState().cart;
const available = () => readProductsCache()[0]?.variants[0]?.quantity;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.lookup.mockResolvedValue(match);
  mocks.find.mockResolvedValue(product);
  mocks.allowance.mockResolvedValue({ allowed: true });
  queryClient.setQueryData([...productKeys.catalog(), "register"], { data: [product], fromCache: false });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useCartStore.getState().resetCart();
  queryClient.clear();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

function burst(target: HTMLElement, suffix = "Enter") {
  for (const key of barcode) {
    fireEvent.keyDown(target, { key });
    if (target instanceof HTMLInputElement)
      fireEvent.change(target, { target: { value: target.value + key } });
  }
  return fireEvent.keyDown(target, { key: suffix });
}

it("isolates the Windows label chooser from checkout and resumes scanning on close", async () => {
  const printLabel = vi.fn();
  const { rerender } = render(register());
  expect(screen.queryByRole("button", { name: "Print label" })).toBeNull();
  vi.stubGlobal("ezposDesktop", { terminalId: 1 });
  rerender(register());
  expect(screen.queryByRole("button", { name: "Print label" })).toBeNull();
  vi.stubGlobal("ezposDesktop", { terminalId: 1, printLabel });
  rerender(register(false));
  expect(screen.getByRole("button", { name: "Print label" })).toBeDisabled();
  rerender(register());
  fireEvent.click(screen.getByRole("button", { name: "Print label" }));
  const dialog = await screen.findByRole("dialog");
  burst(dialog);
  burst(document.body);
  expect(mocks.lookup).not.toHaveBeenCalled();
  expect(printLabel).not.toHaveBeenCalled();
  expect(cart()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  burst(document.body);
  await waitFor(() => expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith(barcode));
});

it("accepts the wireless label via F8, suppresses double emits, and increments a deliberate rescan", async () => {
  render(register());
  const input = screen.getByRole("searchbox");
  emitHotkey("barcode-focus");
  expect(input).toHaveFocus();
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  expect(burst(input)).toBe(false);
  expect(input).toHaveValue("");
  burst(input);
  await waitFor(() => expect(cart()[0]?.quantity).toBe(1));
  expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith(barcode);
  expect(available()).toBe(2);
  now.mockReturnValue(1500);
  expect(burst(input, "Tab")).toBe(false);
  await waitFor(() => expect(cart()[0]?.quantity).toBe(2));
  expect(cart()).toHaveLength(1);
  expect(available()).toBe(1);
  expect(input).toHaveFocus();
  expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
});

it("preserves the next search during an in-flight lookup and ignores unknown barcodes", async () => {
  const lookup = deferred<typeof match>();
  mocks.lookup.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce({ matchType: "not_found" });
  const pendingScan = createRef<() => boolean>();
  render(<MemoryRouter><ProductList pendingScanRef={pendingScan} /></MemoryRouter>);
  const input = screen.getByRole("searchbox");
  burst(input);
  expect(pendingScan.current?.()).toBe(true);
  fireEvent.change(input, { target: { value: "next search" } });
  await act(async () => { lookup.resolve(match); });
  expect(pendingScan.current?.()).toBe(false);
  expect(cart()[0]?.quantity).toBe(1);
  expect(input).toHaveValue("next search");
  fireEvent.change(input, { target: { value: "unknown" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByText("Unknown barcode")).toBeVisible();
  expect(cart()[0]?.quantity).toBe(1);
  expect(available()).toBe(2);
});

it("protects checkout dialogs, disabled focused input, and ordinary keyboard navigation", async () => {
  const { rerender } = render(register(false));
  const input = screen.getByRole("searchbox");
  burst(input);
  rerender(<>{register()}<div role="dialog" aria-modal="true"><button>Pay</button></div></>);
  burst(screen.getByText("Pay"));
  burst(document.body);
  rerender(register());
  fireEvent.change(input, { target: { value: "rice" } });
  expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
  await act(async () => {});
  expect(mocks.lookup).not.toHaveBeenCalled();
  expect(cart()).toHaveLength(0);
  expect(burst(document.body, "Tab")).toBe(false);
  await waitFor(() => expect(cart()[0]?.quantity).toBe(1));
  expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith(barcode);
});

it.each(["lookup", "find", "allowance"] as const)("rejects a delayed %s across payment and a new cart", async stage => {
  const pending = deferred<unknown>();
  mocks[stage].mockReturnValueOnce(pending.promise);
  const { rerender } = render(register());
  burst(document.body);
  await waitFor(() => expect(mocks[stage]).toHaveBeenCalled());
  rerender(register(false));
  rerender(register());
  await act(async () => {
    pending.resolve({ lookup: match, find: product, allowance: { allowed: true } }[stage]);
  });
  expect(cart()).toHaveLength(0);
  expect(available()).toBe(3);
});

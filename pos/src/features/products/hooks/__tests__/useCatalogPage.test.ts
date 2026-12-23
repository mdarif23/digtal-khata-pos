import { beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "@/lib/queryClient.js";
import api from "@/api/axios.js";
import { loadProductsWithCache, readProductSnapshot } from "@/features/pos/public/product-catalog.js";
import { productCatalogScope } from "@/features/pos/public/catalog-scope.js";
import { lookupRegisterBarcode, localPage, allMatchingProducts, findCatalogVariant } from "../useCatalogPage.js";
import { productCatalogActions, readCompleteProductsCache, readProductsCache, productKeys } from "../useProducts.js";
import type { ProductType } from "../../product.schema.js";

vi.mock("@/api/axios.js", () => ({
  default: { get: vi.fn() }, getActiveBusinessId: () => 1, getActiveLocationId: () => 2,
}));
vi.mock("@/features/pos/public/catalog-scope.js", () => ({
  productCatalogScope: vi.fn(() => "user1:business1:location2"),
}));
vi.mock("@/features/pos/public/product-catalog.js", () => ({
  readProductSnapshot: vi.fn(),
  loadProductsWithCache: vi.fn((fetcher: () => Promise<never>) => fetcher()),
}));
vi.mock("@/features/pos/public/cart-quantities.js", () => ({
  currentCartQuantities: () => new Map([[11, 6]]),
}));
const rows = [1, 2, 3, 4].map(id => ({
  id, name: "Product " + id, categoryId: 3, brandId: 2, status: id === 3 ? "draft" : "active",
  variants: [{ id: id + 10, sku: "XYZ-" + id, quantity: id === 2 ? 1 : 10 }],
})) as unknown as ProductType[];
const get = vi.mocked(api.get);
beforeEach(() => {
  queryClient.clear();
  get.mockReset();
  vi.mocked(productCatalogScope).mockReset();
  vi.mocked(readProductSnapshot).mockReset();
});

it("filters the complete offline snapshot before advancing the product cursor", () => {
  const filters = { status: "active", search: "xyz", categoryId: "3", brandId: "2" } as const;
  expect(localPage(rows, filters, 0, 2).nextAfterId).toBe(2);
  expect(localPage(rows, filters, 2, 2).data).toEqual([rows[3]]);
  expect(localPage(rows, { ...filters, stock: "low-stock" }, 0, 2).data).toEqual([rows[1]]);
  expect(localPage(rows, { ...filters, search: "missing" }, 0, 2).data).toEqual([]);
});

it("deducts cart units, guards repeated takes and never grants stock from a register page", async () => {
  get.mockResolvedValue({ data: { items: rows.slice(0, 1), nextAfterId: null } });
  await findCatalogVariant(11);
  expect(readCompleteProductsCache()).toEqual([]);
  expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(4);
  queryClient.setQueryData(productKeys.catalog(), { data: rows, fromCache: false });
  expect(productCatalogActions.tryTakeVariantStock(11, 4)).toBe(true);
  expect(productCatalogActions.tryTakeVariantStock(11, 1)).toBe(false);
  productCatalogActions.returnVariantStock(11, 2);
  expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(2);
});

it("exports all matching pages and rejects a non-advancing cursor", async () => {
  get.mockResolvedValueOnce({data: {items: rows.slice(0, 2), nextAfterId: 2}})
    .mockResolvedValueOnce({data: {items: rows.slice(2), nextAfterId: null}});
  expect(await allMatchingProducts({status: "all"})).toEqual(rows);
  get.mockResolvedValueOnce({data: {items: rows, nextAfterId: 1}});
  await expect(allMatchingProducts({ status: "all" })).rejects.toThrow("Invalid product page");
});

it("discards a late cached variant after a register change", async () => {
  const error = new Error("Network Error");
  get.mockRejectedValueOnce(error);
  vi.mocked(loadProductsWithCache).mockImplementationOnce(async fetcher => {
    await expect(fetcher()).rejects.toBe(error);
    vi.mocked(productCatalogScope).mockReturnValue("different-terminal");
    return { data: rows, fromCache: true };
  });
  await expect(findCatalogVariant(11)).rejects.toBe(error);
  expect(readProductsCache()).toEqual([]);
});

it("scans unseen offline SKUs without contacting the server and discards a late snapshot on terminal change", async () => {
  const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    vi.mocked(readProductSnapshot).mockResolvedValue(rows);
    await lookupRegisterBarcode("XYZ-2");
    const found = await lookupRegisterBarcode("xyz-1");
    expect(found).toMatchObject({ variantId: 11, stockAtLocation: 4 });
    expect(readCompleteProductsCache()).toEqual([]);
    vi.mocked(readProductSnapshot).mockImplementationOnce(async () => {
      vi.mocked(productCatalogScope).mockReturnValue("different-terminal");
      return rows;
    });
    await expect(lookupRegisterBarcode("xyz-4")).rejects.toThrow("Register changed");
    expect(readProductsCache()).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  } finally {
    connection.mockRestore();
  }
});

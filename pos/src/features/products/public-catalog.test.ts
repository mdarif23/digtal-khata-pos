import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "@/lib/queryClient.js";
import {
  productCatalogActions,
  productKeys,
  readProductsCache,
} from "./public/catalog.js";
import { readPreparedProducts } from "./public/prepared-catalog.js";

const scope = vi.hoisted(() => ({ business: 7, location: 2 }));
vi.mock("@/api/axios.js", () => ({
  default: {},
  getActiveBusinessId: () => scope.business,
  getActiveLocationId: () => scope.location,
}));

afterEach(() => {
  queryClient.clear();
  scope.business = 7;
  scope.location = 2;
});

const rows = (quantity: number) => [{ id: 5, variants: [{ id: 19, quantity }] }];

it("reserves from the active register and prepares allowances only from persisted catalog data", () => {
  const catalog = productKeys.catalog();
  expect(catalog).toEqual(["products", 7, 2, "catalog", expect.any(String)]);
  queryClient.setQueryData(catalog, { data: rows(8), fromCache: false });
  queryClient.setQueryData([...catalog, "register"], { data: rows(2), fromCache: false });

  expect(readProductsCache()).toEqual(rows(2));
  expect(readPreparedProducts()).toEqual([]);
  expect(productCatalogActions.tryTakeVariantStock(19, 3)).toBe(false);
  queryClient.setQueryData(catalog, { data: rows(8), fromCache: false, persisted: true });
  expect(productCatalogActions.tryTakeVariantStock(19, 2)).toBe(true);
  expect(readProductsCache()).toEqual(rows(0));
  expect(readPreparedProducts()).toEqual(rows(6));
});

it("keeps catalog reads and stock patches scoped across branch and business switches", () => {
  queryClient.setQueryData(productKeys.catalog(), { data: rows(9), fromCache: true, persisted: true });
  scope.location = 3;
  expect(readProductsCache()).toEqual([]);
  expect(readPreparedProducts()).toEqual([]);
  queryClient.setQueryData(productKeys.catalog(), { data: rows(4), fromCache: true, persisted: true });
  expect(productCatalogActions.tryTakeVariantStock(19, 1)).toBe(true);
  scope.business = 8;
  expect(readProductsCache()).toEqual([]);
  expect(productCatalogActions.tryTakeVariantStock(19, 1)).toBe(false);
  scope.business = 7;
  expect(readProductsCache()).toEqual(rows(3));
  scope.location = 2;
  expect(readPreparedProducts()).toEqual(rows(9));
});

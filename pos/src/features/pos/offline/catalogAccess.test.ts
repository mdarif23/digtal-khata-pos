import { beforeEach, expect, it, vi } from "vitest";
import { loadProductsWithCache, readProductSnapshot } from "../public/product-catalog.js";
import { productCatalogScope } from "../public/catalog-scope.js";
import { loadCustomersWithCache } from "../public/customer-catalog.js";
import { cacheCatalog, readCatalog, registerScope } from "./db.js";

vi.mock("./db.js", () => ({
  STORE_PRODUCTS: "catalog_products", STORE_CUSTOMERS: "catalog_customers",
  cacheCatalog: vi.fn(), readCatalog: vi.fn(), registerScope: vi.fn(),
}));
vi.mock("./offlineStore.js", () => ({
  useOfflineStore: { getState: () => ({ offlineMode: false }), setState: vi.fn() },
}));

const rows = [{ id: 11 }];
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(registerScope).mockImplementation(prefix => prefix + ":1:2:l3:t4");
  vi.mocked(cacheCatalog).mockResolvedValue(undefined);
  vi.mocked(readCatalog).mockResolvedValue(rows);
});

it("reads only the active product snapshot and rejects a late barcode result", async () => {
  expect(productCatalogScope()).toBe("products:1:2:l3:t4");
  expect(await readProductSnapshot()).toEqual(rows);
  expect(readCatalog).toHaveBeenCalledWith("catalog_products", productCatalogScope());
  vi.mocked(readCatalog).mockImplementationOnce(async () => {
    vi.mocked(registerScope).mockReturnValue("products:1:2:l3:t5");
    return rows;
  });
  await expect(readProductSnapshot()).rejects.toThrow("Register changed");
});

it("does not save a product refresh to a different register", async () => {
  await expect(loadProductsWithCache(async () => {
    vi.mocked(registerScope).mockReturnValue("products:1:2:l3:t5");
    return rows;
  })).rejects.toThrow("Register changed");
  expect(cacheCatalog).not.toHaveBeenCalled();
});

it("keeps fresh online products usable without advertising a failed save", async () => {
  vi.mocked(cacheCatalog).mockRejectedValueOnce(Error("quota exceeded"));
  await expect(loadProductsWithCache(async () => rows)).resolves.toEqual({
    data: rows, fromCache: false, persisted: false,
  });
  expect(cacheCatalog).toHaveBeenCalledWith("catalog_products", productCatalogScope(), rows);
  expect(readCatalog).not.toHaveBeenCalled();
});

for (const [catalog, load] of [["products", loadProductsWithCache], ["customers", loadCustomersWithCache]] as const) {
  it(catalog + " uses a scoped snapshot only on network failures", async () => {
    for (const error of [{ response: undefined }, { isAxiosError: true, code: "ERR_NETWORK" }]) {
      await expect(load(async () => { throw error; })).resolves.toEqual({ data: rows, fromCache: true });
      expect(readCatalog).toHaveBeenCalledWith("catalog_" + catalog, catalog + ":1:2:l3:t4");
    }
    vi.mocked(readCatalog).mockResolvedValueOnce(null);
    const error = { response: undefined };
    await expect(load(async () => { throw error; })).rejects.toBe(error);
  });

  it(catalog + " never substitutes cached records for a denial or cancelled request", async () => {
    for (const error of [{ response: { status: 403 } }, { response: undefined, code: "ERR_CANCELED" }]) {
      await expect(load(async () => { throw error; })).rejects.toBe(error);
    }
    expect(readCatalog).not.toHaveBeenCalled();
  });
}

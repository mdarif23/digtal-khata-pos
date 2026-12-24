import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchProductsWithOfflineCache,
  productKeys,
  readProductsCache,
  useProductsQuery,
} from "../useProducts.js";
import { productCatalogActions } from "../useProducts.js";
import { queryClient } from "@/lib/queryClient.js";
import type { ProductType } from "../../product.types.js";

vi.mock("@/api/axios.js", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  getActiveBusinessId: () => 1,
  getActiveLocationId: () => 2,
}));

vi.mock("@/features/pos/public/catalog-scope.js", () => ({
  productCatalogScope: vi.fn(() => "products"),
}));
vi.mock("@/features/pos/public/product-catalog.js", () => ({
  loadProductsWithCache: vi.fn(async (fetcher: () => Promise<ProductType[]>) => ({
    data: await fetcher(), fromCache: false,
  })),
}));

import axios from "@/api/axios.js";
import { loadProductsWithCache } from "@/features/pos/public/product-catalog.js";
import { productCatalogScope } from "@/features/pos/public/catalog-scope.js";

const mockedGet = vi.mocked(axios.get);
const loadCatalog = vi.mocked(loadProductsWithCache);

const product = (id: number, variantId: number, quantity: number): ProductType =>
  ({
    id,
    name: `Product ${id}`,
    variants: [{ id: variantId, quantity }],
  }) as unknown as ProductType;

function Probe() {
  const query = useProductsQuery();
  if (query.isPending) return <div>loading</div>;
  if (query.error) return <div>error</div>;
  return <div>{(query.data ?? []).map((p) => p.name).join("|")}</div>;
}

function renderProbe() {
  // The library singleton queryClient — the same instance the store actions
  // and readProductsCache read/write. Cleared between tests.
  return render(
    <QueryClientProvider client={queryClient}>
      <Probe />
    </QueryClientProvider>,
  );
}

describe("useProductsQuery (Phase 6 Feature 1 — products catalog domain)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockReset();
    vi.mocked(productCatalogScope).mockReset();
    loadCatalog.mockReset();
    queryClient.clear();
    // The app singleton defaults to retry: 1 with a 1s backoff — disable for
    // deterministic error-state assertions in this file only.
    queryClient.setDefaultOptions({ queries: { retry: false } });
  });

  it("loads the catalog and renders it", async () => {
    mockedGet.mockResolvedValueOnce({
      data: [product(1, 11, 10), product(2, 22, 5)],
    } as never);
    renderProbe();
    await waitFor(() =>
      expect(screen.getByText("Product 1|Product 2")).toBeInTheDocument(),
    );
    expect(mockedGet).toHaveBeenCalledWith("/products", { params: { pageSize: 500, afterId: 0 } });
  });

  it("joins cursor pages in order and only caches a complete list", async () => {
    mockedGet.mockResolvedValueOnce({ data: { items: [product(8, 20, 2)], nextAfterId: 8 } } as never)
      .mockResolvedValueOnce({ data: { items: [product(12, 24, 3)], nextAfterId: null } } as never);
    const result = await fetchProductsWithOfflineCache();
    expect(result.data.map(p => p.id)).toEqual([8, 12]);
    expect(mockedGet).toHaveBeenLastCalledWith("/products", { params: { pageSize: 500, afterId: 8 } });
  });

  it("rejects a repeated cursor instead of looping or duplicating stock", async () => {
    mockedGet.mockResolvedValue({ data: { items: [product(8, 20, 2)], nextAfterId: 8 } } as never);
    await expect(fetchProductsWithOfflineCache()).rejects.toThrow("Invalid catalog order");
  });

  it("rejects an in-flight catalog after a register change", async () => {
    loadCatalog.mockImplementationOnce(async () => {
      vi.mocked(productCatalogScope).mockReturnValue("products:l1:t3");
      return { data: [product(1, 11, 1)], fromCache: false, persisted: true };
    });
    await expect(fetchProductsWithOfflineCache()).rejects.toThrow("Register changed");
    expect(readProductsCache()).toEqual([]);
  });

  it("advertises persisted products only while the original register is active", async () => {
    const ready = vi.fn();
    const online = { data: [product(1, 11, 1)], fromCache: false };
    vi.useFakeTimers();
    window.addEventListener("ezpos:catalog-ready", ready);
    try {
      loadCatalog.mockResolvedValueOnce({ ...online, persisted: false });
      expect(await fetchProductsWithOfflineCache()).toEqual({ ...online, persisted: false });
      vi.advanceTimersByTime(0);
      expect(ready).not.toHaveBeenCalled();
      loadCatalog.mockResolvedValue({ ...online, persisted: true });
      await fetchProductsWithOfflineCache();
      vi.mocked(productCatalogScope).mockReturnValue("products:l1:t3");
      vi.advanceTimersByTime(0);
      expect(ready).not.toHaveBeenCalled();
      await fetchProductsWithOfflineCache();
      vi.advanceTimersByTime(0);
      expect(ready).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("ezpos:catalog-ready", ready);
      vi.useRealTimers();
    }
  });

  it("keeps a second register out of the first register's full query cache", () => {
    queryClient.setQueryData(productKeys.catalog(), { data: [product(1, 11, 1)], persisted: true });
    vi.mocked(productCatalogScope).mockReturnValueOnce("products:l1:t3");
    expect(queryClient.getQueryData(productKeys.catalog())).toBeUndefined();
  });

  it("keeps the prior full cache when a later page loses its connection", async () => {
    const error = Object.assign(new Error("Network Error"), { response: undefined });
    mockedGet.mockResolvedValueOnce({ data: { items: [product(1, 5, 2)], nextAfterId: 1 } } as never)
      .mockRejectedValueOnce(error);
    loadCatalog.mockImplementationOnce(async fetcher => {
      await expect(fetcher()).rejects.toBe(error);
      return { data: [product(7, 77, 3)], fromCache: true };
    });
    const result = await fetchProductsWithOfflineCache();
    expect(loadCatalog).toHaveBeenCalledOnce();
    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(result.fromCache).toBe(true);
    expect(result.data.map(p => p.id)).toEqual([7]);
  });

  it("invalidate-on-signal (stock/product revision) refetches the catalog", async () => {
    mockedGet
      .mockResolvedValueOnce({ data: [product(1, 11, 10)] } as never)
      .mockResolvedValueOnce({
        data: [product(1, 11, 10), product(2, 22, 5)],
      } as never);
    renderProbe();
    await waitFor(() => expect(screen.getByText("Product 1")).toBeInTheDocument());

    await queryClient.invalidateQueries({ queryKey: productKeys.all });

    await waitFor(() =>
      expect(screen.getByText("Product 1|Product 2")).toBeInTheDocument(),
    );
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });

  it("renders the complete offline snapshot returned by the catalog loader", async () => {
    loadCatalog.mockResolvedValueOnce({ data: [product(7, 77, 3)], fromCache: true });
    renderProbe();
    await waitFor(() => expect(screen.getByText("Product 7")).toBeInTheDocument());
  });

  it("surfaces non-network failures as the query error state", async () => {
    mockedGet.mockRejectedValue({
      response: { status: 500, data: { message: "boom" } },
    });
    renderProbe();
    await waitFor(() => expect(screen.getByText("error")).toBeInTheDocument());
  });

  it("propagates denied and canceled loads without substituting previous register rows", async () => {
    queryClient.setQueryData(productKeys.catalog(), { data: [product(1, 11, 3)], persisted: true });
    for (const error of [{ response: { status: 403 } }, { code: "ERR_CANCELED", response: undefined }]) {
      mockedGet.mockRejectedValueOnce(error);
      await expect(fetchProductsWithOfflineCache()).rejects.toBe(error);
    }
    expect(loadCatalog).toHaveBeenCalledTimes(2);
  });

  it("keys the catalog by business + location scope", () => {
    expect(productKeys.all).toEqual(["products"]);
    expect(productKeys.catalog()).toEqual(["products", 1, 2, "catalog", "products"]);
  });

  it("optimistic stock actions patch the catalog cache with the same math", async () => {
    mockedGet.mockResolvedValue({ data: [product(1, 11, 10)] } as never);
    await queryClient.prefetchQuery({
      queryKey: productKeys.catalog(),
      queryFn: fetchProductsWithOfflineCache,
    });

    productCatalogActions.takeVariantStock(11, 4);
    expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(6);
    // Clamped at 0 (FIFO sales can never drive stock negative).
    productCatalogActions.takeVariantStock(11, 100);
    expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(0);
    productCatalogActions.returnVariantStock(11, 2);
    expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(2);
  });

  it("reserves stock only when the requested quantity is available", async () => {
    mockedGet.mockResolvedValue({ data: [product(1, 11, 10)] } as never);
    await queryClient.prefetchQuery({
      queryKey: productKeys.catalog(),
      queryFn: fetchProductsWithOfflineCache,
    });

    expect(productCatalogActions.tryTakeVariantStock(11, 7)).toBe(true);
    expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(3);
    expect(productCatalogActions.tryTakeVariantStock(11, 4)).toBe(false);
    expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(3);
    expect(productCatalogActions.tryTakeVariantStock(11, 3)).toBe(true);
    expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(0);
    expect(productCatalogActions.tryTakeVariantStock(11, 0.1)).toBe(false);
  });

  it("adjustVariantStock patches the cache with the server-returned quantity", async () => {
    vi.mocked(axios.post).mockResolvedValueOnce({
      data: { data: { quantity: 42 } },
    } as never);
    mockedGet.mockResolvedValue({ data: [product(1, 11, 10)] } as never);
    await queryClient.prefetchQuery({
      queryKey: productKeys.catalog(),
      queryFn: fetchProductsWithOfflineCache,
    });

    const result = await productCatalogActions.adjustVariantStock(11, {
      quantity: 42,
      reason: "count_correction",
    } as never);
    expect(result.quantity).toBe(42);
    expect(readProductsCache()[0]?.variants[0]?.quantity).toBe(42);
  });
});

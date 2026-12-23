import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import api, { getBoundTerminalId } from "@/api/axios.js";
import { queryClient } from "@/lib/queryClient.js";
import { useCartStore } from "@/features/pos/stores/useCartStore.js";
import { cartQuantityByVariant } from "@/features/pos/bundleCart.js";
import { createCatalogLookup, findCatalogVariant as findBarcode, toCatalogLookupMatch } from "@/features/barcodes/scanning/catalogLookup.js";
import { registerScope, readCatalog, STORE_PRODUCTS } from "@/features/pos/offline/db.js";
import { loadProductsWithCache } from "@/features/pos/offline/catalog.js";
import { productKeys, registerKey, readProductsCache, fetchProductsWithOfflineCache, type ProductsCache } from "./useProducts.js";
import type { ProductType } from "../product.schema.js";
import { getProductStockState } from "../utils/getProductStockState.js";

type Filters = {
  search?: string;
  status: "all" | "active" | "draft" | "inactive";
  stock?: "all" | "in-stock" | "low-stock" | "out-of-stock";
  brandId?: string;
  categoryId?: string;
  variantId?: number;
};
type Page = ProductsCache & { nextAfterId: number | null; checkedAt?: number };

export function localPage(rows: ProductType[], filters: Filters, afterId: number, limit: number) {
  const term = filters.search?.trim().toLowerCase();
  const data: ProductType[] = [];
  for (const row of rows) {
    if (!row.id || row.id <= afterId ||
      (filters.status !== "all" && (row.status ?? "active") !== filters.status) ||
      (filters.categoryId && filters.categoryId !== "all" && String(row.categoryId) !== filters.categoryId) ||
      (filters.brandId && filters.brandId !== "all" && String(row.brandId) !== filters.brandId) ||
      (filters.stock && filters.stock !== "all" && getProductStockState(row) !== filters.stock) ||
      (filters.variantId && !row.variants.some(v => v.id === filters.variantId)) ||
      (term && !row.name.toLowerCase().includes(term) && !row.variants.some(v =>
        v.sku.toLowerCase().includes(term) || v.barcode?.toLowerCase().includes(term)))) continue;
    if (data.length === limit) return { data, nextAfterId: data.at(-1)!.id!, fromCache: true };
    data.push(row);
  }
  return { data, nextAfterId: null, fromCache: true };
}

async function requestPage(filters: Filters, afterId: number, pageSize: number, signal?: AbortSignal): Promise<Page> {
  const scope = registerScope("products");
  const params = Object.fromEntries(Object.entries(filters).filter(([key, value]) =>
    value && !(key !== "search" && key !== "status" && value === "all")));
  try {
    const { data } = await api.get<{ items: ProductType[]; nextAfterId: number | null }>("/products", {
      params: { ...params, afterId, pageSize }, ...(signal ? { signal } : {}),
    });
    if (scope !== registerScope("products") || signal?.aborted) throw new Error("Register changed.");
    if (!Array.isArray(data?.items) || data.items.length > pageSize ||
      data.items.some((row, i) => !Number.isSafeInteger(row.id) || row.id! <= (data.items[i - 1]?.id ?? afterId)) ||
      (data.nextAfterId !== null && (!data.items.length || data.nextAfterId !== data.items.at(-1)?.id))) {
      throw new Error("Invalid product page.");
    }
    // Stock edits patch the query's updatedAt locally. Only stamp a verified
    // response so adding a product cannot make stale data look current.
    return { data: data.items, nextAfterId: data.nextAfterId, fromCache: false,
      ...(window.ezposDesktop && { checkedAt: Date.now() }) };
  } catch (error) {
    if (signal?.aborted || scope !== registerScope("products")) throw error;
    // Only network errors may read the last complete, scoped snapshot.
    const cached = await loadProductsWithCache<ProductType>(async () => { throw error; });
    return localPage(cached.data, filters, afterId, pageSize);
  }
}

// Keep recent rows and every cart line available to scanners and quantity
// controls. Never publish a page to the full-catalog or IndexedDB key.
function remember(page: Page) {
  const held = cartQuantityByVariant(useCartStore.getState().cart);
  const data = page.data.map(row => ({
    ...row, variants: row.variants.map(v => v.id && held.has(v.id)
      ? { ...v, quantity: Math.max(0, v.quantity - held.get(v.id)!) } : v),
  }));
  queryClient.setQueryData<ProductsCache>(registerKey(), previous => {
    const ids = new Set(data.map(row => row.id));
    const recent = previous?.data.filter(row => !ids.has(row.id)) ?? [];
    return { data: [...data, ...recent.filter((row, index) => index < 500 - data.length ||
      row.variants.some(v => v.id && held.has(v.id)))], fromCache: page.fromCache };
  });
  return { ...page, data };
}

const onlineLookup = createCatalogLookup(readProductsCache);

// Offline scanners must also find products outside the register's recent rows.
// Read only the last complete snapshot for this user, branch and terminal.
export async function lookupRegisterBarcode(code: string) {
  if (navigator.onLine) return onlineLookup(code);
  const normalized = code.trim().toLowerCase();
  const current = queryClient.getQueryData<ProductsCache>(registerKey());
  const local = findBarcode(current?.data ?? [], normalized);
  if (local) return toCatalogLookupMatch(local.product, local.variant);
  const scope = registerScope("products");
  const snapshot = await readCatalog<ProductType>(STORE_PRODUCTS, scope);
  if (scope !== registerScope("products")) throw new Error("Register changed during barcode lookup.");
  const match = findBarcode(snapshot ?? [], normalized);
  if (!match) throw new Error("Barcode missing from the offline catalog. Reconnect to check it.");
  const product = remember({ data: [match.product], fromCache: true, nextAfterId: null }).data[0]!;
  return toCatalogLookupMatch(product, product.variants.find(v => v.id === match.variant.id)!);
}

export async function findCatalogVariant(variantId: number, status: "all" | "active" = "active") {
  const local = readProductsCache().find(row => row.variants.some(v => v.id === variantId));
  if (local && (status === "all" || (local.status ?? "active") === "active") &&
      !queryClient.getQueryState(registerKey())?.isInvalidated) return local;
  const page = await requestPage({ variantId, status }, 0, 1);
  return remember(page).data[0];
}

export async function allMatchingProducts(filters: Filters) {
  const scope = registerScope("products");
  const rows: ProductType[] = [];
  let cursor = 0;
  do {
    const page = await requestPage(filters, cursor, 500);
    if (scope !== registerScope("products") || page.fromCache) throw new Error("Connect to export all matches.");
    rows.push(...page.data);
    cursor = page.nextAfterId ?? 0;
  } while (cursor);
  return rows;
}

export function useCatalogPage(filters: Filters, checkout = false) {
  const normalized = { ...filters, search: filters.search?.trim() ?? "" };
  const identity = JSON.stringify([registerScope("products"), normalized]);
  const [position, setPosition] = useState({ identity, cursors: [0] });
  const cursors = position.identity === identity ? position.cursors : [0];
  useEffect(() => {
    if (position.identity !== identity) setPosition({ identity, cursors: [0] });
  }, [identity, position.identity]);
  const afterId = cursors.at(-1)!;
  const result = useQuery({
    queryKey: [...productKeys.catalog(), "page", checkout, identity, afterId],
    networkMode: "always", staleTime: 0, retry: false, gcTime: 60_000,
    queryFn: async ({ signal }) => {
      const page = await requestPage(normalized, afterId, checkout ? 48 : 50, signal);
      return checkout ? remember(page) : page;
    },
  });
  const terminal = getBoundTerminalId();
  const [, business, location] = productKeys.catalog();
  const ready = result.isSuccess && !result.data.fromCache;
  useEffect(() => {
    if (!checkout || !terminal || !ready) return;
    void queryClient.prefetchQuery({ queryKey: productKeys.catalog(), queryFn: fetchProductsWithOfflineCache });
  }, [checkout, terminal, ready, business, location]);
  const next = result.data?.nextAfterId;
  return {
    ...result, checkedAt: result.data?.checkedAt, data: result.data?.data, pageNumber: cursors.length, hasNext: next != null,
    previous: () => { if (cursors.length > 1) setPosition({ identity, cursors: cursors.slice(0, -1) }); },
    next: () => { if (next != null) setPosition({ identity, cursors: [...cursors, next] }); },
    exportAll: () => allMatchingProducts(normalized),
  };
}

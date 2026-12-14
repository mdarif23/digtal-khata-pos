import { useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient.js";
import { getActiveBusinessId, getActiveLocationId } from "@/api/axios.js";
import {
  adjustVariantStockApi,
  createProductApi,
  getProductsApi,
  updateProductApi,
} from "@/features/products/product.api.js";
import { registerScope } from "@/features/pos/offline/db.js";
import { loadProductsWithCache } from "@/features/pos/offline/catalog.js";
import type {
  ProductType,
  StockAdjustmentInput,
  StockAdjustmentResult,
} from "@/features/products/product.types.js";
import type { ProductTypeOutput } from "@/features/products/product.schema.js";

/**
 * Product catalog data (Phase 6 Feature 1, domain 2). The canonical catalog
 * list moves to TanStack Query; option groups (brands/categories/suppliers/
 * units, variant types/options) stay in useProductStore until their own
 * migration commit.
 *
 * The queryFn IS the offline wrapper — loadProductsWithCache owns the
 * IndexedDB catalog cache exactly as before (network error → cached rows +
 * offlineMode; cached === null → rethrow), so offline checkout keeps
 * working with one source of truth.
 */

export interface ProductsCache {
  data: ProductType[];
  fromCache: boolean;
  persisted?: boolean;
}

export const productKeys = {
  all: ["products"] as const,
  catalog: () =>
    [
      "products",
      getActiveBusinessId(),
      getActiveLocationId(),
      "catalog",
      registerScope("products"),
    ] as const,
  // Aligned with the pre-existing ["product","select-options"] TanStack key
  // (useProductUom / BarcodeGeneratorPage) — one cache for the same payload
  // instead of the old Zustand+TQ dual cache.
  selectOptions: () => ["product", "select-options"] as const,
  variantOptions: () => ["product", "variant-options"] as const,
};

/** Shared queryFn — also used by useInitializeApp's warm-start prefetch. */
export function fetchProductsWithOfflineCache(): Promise<ProductsCache> {
  const scope = registerScope("products");
  return loadProductsWithCache<ProductType>(getProductsApi).then(result => {
    // The bootstrap may have run before the first catalog was available.
    if (result.persisted) setTimeout(() => {
      if (scope === registerScope("products")) window.dispatchEvent(new Event("ezpos:catalog-ready"));
    }, 0);
    return result;
  });
}

export function useProductsQuery(enabled = true) {
  return useQuery({
    enabled,
    queryKey: productKeys.catalog(),
    queryFn: fetchProductsWithOfflineCache,
    select: (result) => result.data,
  });
}

/**
 * Imperative read of the current cached catalog — replaces the old
 * useProductStore.getState().products reads in non-reactive contexts
 * (barcode scan chains, cart restore, offline allowance prep).
 */
export const registerKey = () => [...productKeys.catalog(), "register"] as const;

export function useRegisterProducts() {
  return useQuery<ProductsCache>({
    queryKey: registerKey(), enabled: false,
    queryFn: async () => ({ data: [], fromCache: false }),
  }).data?.data;
}

export function readProductsCache(): ProductType[] {
  return queryClient.getQueryData<ProductsCache>(registerKey())?.data ?? readCompleteProductsCache();
}

export function readPreparedProducts() {
  const cached = queryClient.getQueryData<ProductsCache>(productKeys.catalog());
  return cached?.persisted ? cached.data : [];
}

export function readCompleteProductsCache(): ProductType[] {
  return queryClient.getQueryData<ProductsCache>(productKeys.catalog())?.data ?? [];
}

// A cart edit touches one variant. Preserve object identity for every
// other product so the data layer can reuse its existing references.
function withStock(rows: ProductType[], variantId: number, update: (quantity: number) => number | null) {
  const index = rows.findIndex(product => product.variants.some(v => v.id === variantId));
  const product = rows[index];
  if (!product) return rows;
  const variants = product.variants.slice();
  const variantIndex = variants.findIndex(v => v.id === variantId);
  const variant = variants[variantIndex]!;
  const quantity = update(variant.quantity);
  if (quantity === null || quantity === variant.quantity) return rows;
  variants[variantIndex] = { ...variant, quantity };
  const next = rows.slice();
  next[index] = { ...product, variants };
  return next;
}

function patchCatalogCache(map: (rows: ProductType[]) => ProductType[]): void {
  queryClient.setQueriesData<ProductsCache>({ queryKey: productKeys.catalog(),
    predicate: query => query.queryKey[5] !== "overview",
  }, (current) => {
    if (!current || !Array.isArray(current.data)) return current;
    const data = map(current.data);
    return data === current.data ? current : { ...current, data };
  },
  );
}

/**
 * Catalog mutations (Phase 6 Feature 1, domain 2) — plain async functions
 * with the exact contracts the store actions had: local cache patch, NO
 * refetch, same clamping (take clamps at 0 — FIFO sales never go negative).
 * adjustVariantStock is display-first; the backend stays authoritative.
 */
export const productCatalogActions = {
  returnVariantStock: (variantId: number, quantity: number): void =>
    patchCatalogCache(rows => withStock(rows, variantId, previous => previous + quantity)),
  takeVariantStock: (variantId: number, quantity: number): void =>
    patchCatalogCache(rows => withStock(rows, variantId, previous => Math.max(0, previous - quantity))),
  tryTakeVariantStock: (variantId: number, quantity: number): boolean => {
    if (!Number.isFinite(quantity) || quantity <= 0) return false;
    // The active register wins over stale pages or a background offline snapshot.
    const row = readProductsCache().find(product => product.variants.some(v => v.id === variantId));
    const available = row?.variants.find(v => v.id === variantId)?.quantity;
    if (available == null || !Number.isFinite(available) || available < quantity) return false;
    let reserved = false;
    patchCatalogCache(rows => withStock(rows, variantId, available => {
      if (!Number.isFinite(available) || available < quantity) return null;
      reserved = true;
      return available - quantity;
    }));
    return reserved;
  },
  adjustVariantStock: async (variantId: number, data: StockAdjustmentInput) => {
    const result = await adjustVariantStockApi(variantId, data);
    patchCatalogCache(rows => withStock(rows, variantId, () => result.quantity));
    return result;
  },
  createProduct: async (data: ProductTypeOutput) => {
    const response = await createProductApi(data);
    // The POST returns only { productId } — refresh the catalog so the new
    // product is visible immediately (P3: create-cache synchronization).
    await queryClient.invalidateQueries({ queryKey: productKeys.catalog() });
    return response.data;
  },
  updateProduct: async (id: number, data: ProductTypeOutput) => {
    const result = await updateProductApi(id, data);
    const newVariants = data.variants.filter(
      (variant) => variant.id === undefined,
    );
    if (newVariants.length !== result.addedVariants.length) {
      throw new Error(
        "Product was updated, but the server returned an unexpected number of new variants. Refresh the product list.",
      );
    }

    patchCatalogCache((rows) =>
      rows.map((product) => {
        if (product.id !== id) {
          return product;
        }

        return {
          ...product,
          name: data.name,
          categoryId: data.categoryId,
          brandId: data.brandId,
          unitId: data.unitId,
          description: data.description,
          productType: data.productType,
          hasVariants: data.hasVariants,
          trackingType: data.trackingType,
          status: data.status,
          variants: [
            ...product.variants.map((variant) => {
              const updatedVariant = data.variants.find(
                (item) => item.id === variant.id,
              );
              if (!updatedVariant) return variant;

              return {
                ...variant,
                sku: updatedVariant.sku,
                barcode: updatedVariant.barcode,
                sellingPrice: updatedVariant.sellingPrice,
                alertQuantity: updatedVariant.alertQuantity,
                isDefault: updatedVariant.isDefault,
                status: updatedVariant.status,
                options: updatedVariant.options,
              };
            }),
            ...newVariants.map((variant, index) => {
              const created = result.addedVariants[index];
              if (!created) {
                throw new Error(
                  "Product was updated, but a new variant ID was not returned.",
                );
              }
              return {
                ...variant,
                id: created.id,
                sku: created.sku,
                purchaseCost: variant.purchasePrice,
                quantity: 0,
              };
            }),
          ],
        };
      }),
    );
  },
};

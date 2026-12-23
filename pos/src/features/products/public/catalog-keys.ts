import { getActiveBusinessId, getActiveLocationId } from "@/api/axios.js";
import { productCatalogScope } from "@/features/pos/public/catalog-scope.js";

// Sales and sync can invalidate a register's stock without loading product
// queries, which in turn depend on the offline store.
export const productKeys = {
  all: ["products"] as const,
  catalog: () => [
    "products",
    getActiveBusinessId(),
    getActiveLocationId(),
    "catalog",
    productCatalogScope(),
  ] as const,
  selectOptions: () => ["product", "select-options"] as const,
  variantOptions: () => ["product", "variant-options"] as const,
};

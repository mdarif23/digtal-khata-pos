import { productCatalogActions } from "@/features/products/public/catalog.js";
import type { ProductType } from "@/features/products/public/catalog-types";
import { cartQuantityByVariant } from "./bundleCart.js";
import { resolveDefaultSaleUnit } from "./hooks/useSellUnits.js";
import { checkAllowance } from "./offline/allocations.js";
import { readVariantBatches } from "./offline/catalog.js";
import { useOfflineStore } from "./offline/offlineStore.js";
import { useCartStore } from "./stores/useCartStore.js";
import { lineUnitId, type SellUnitRef } from "./types/cart.types.js";
import { productCatalogScope } from "./public/catalog-scope.js";

export function registerOffline() {
  const { online, offlineMode } = useOfflineStore.getState();
  return !navigator.onLine || !online || offlineMode;
}

// Both the product card and the options dialog must be able to display
// the reason inline, even while a modal covers the toast viewport.
export async function addCatalogItem(
  product: ProductType,
  scan?: { unit: SellUnitRef | null; enteredQuantity: number; canAdd?: () => boolean },
): Promise<true | { error: string }> {
  const variantId = product.variants[0]?.id;
  if (!variantId) return { error: "Refresh the catalog to check this product." };
  const scope = productCatalogScope();
  // A piece barcode means exactly one base unit, even when the product
  // button defaults to a package. The allowance always uses base units.
  const unit = scan ? scan.unit : await resolveDefaultSaleUnit(variantId, registerOffline());
  const enteredQuantity = scan?.enteredQuantity ?? 1;
  const quantity = enteredQuantity * (unit?.conversionFactor ?? 1);
  let batch: { id: number; batchNumber: string } | undefined;
  if (registerOffline()) {
    try {
      const cart = useCartStore.getState().cart;
      if (product.trackingType === "batch") {
        const cached = await readVariantBatches(variantId);
        const existing = cart.find(line =>
          line.variants[0]?.id === variantId && lineUnitId(line) === (unit?.uomConversionId ?? null));
        // Adding another unit must not silently replace a cashier's batch
        // selection (or its scan/markdown) with the first cached batch.
        if (existing?.batchId) {
          if (!cached?.some(row => row.id === existing.batchId))
            return { error: "Reconnect to check the selected batch before adding more." };
        } else {
          batch = cached?.[0];
          if (!batch) return { error: "Reconnect to check the available batches for this item." };
        }
      }
      const alreadyHeld = cartQuantityByVariant(cart).get(variantId) ?? 0;
      const allowance = await checkAllowance(variantId, alreadyHeld + quantity);
      if (!allowance.allowed) return { error: allowance.reason };
      // No await between checking this snapshot and reserving. Concurrent
      // clicks must not both spend the same last unit of offline allowance.
      if (useCartStore.getState().cart !== cart)
        return { error: "Cart changed while checking the offline allowance. Try again." };
    } catch {
      return { error: "Could not read offline stock on this PC. Reconnect and refresh the catalog." };
    }
  }
  if (scope !== productCatalogScope() || scan?.canAdd?.() === false)
    return { error: "Register changed. Select this item again." };
  const store = useCartStore.getState();
  if (store.pendingHold) return { error: "Wait for the held basket to finish loading." };
  if (!productCatalogActions.tryTakeVariantStock(variantId, quantity))
    return { error: "Not enough stock available for this quantity." };
  store.addToCart(product, unit ?? undefined, enteredQuantity);
  if (batch) store.setLineBatch(variantId, { id: batch.id, batchNumber: batch.batchNumber }, unit?.uomConversionId);
  return true;
}

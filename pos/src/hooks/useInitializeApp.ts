import { useEffect } from "react";
import { usePermissions } from "./usePermissions";
import {
  fetchProductSelectOptions,
  fetchProductVariantOptions,
} from "@/features/products/hooks/useProductOptions.js";
import { getActiveBusinessId, getActiveLocationId, getSessionUser } from "@/api/axios";
import { useHoldCartStore } from "@/features/pos/stores/useCartStore";
import { useReceiptSettingsStore } from "@/features/pos/stores/useReceiptSettingsStore";
import { queryClient } from "@/lib/queryClient.js";
import {
  customerKeys,
  fetchCustomersWithOfflineCache,
} from "@/features/customers/hooks/useCustomers.js";
import {
  productKeys,
} from "@/features/products/hooks/useProducts.js";

const LAST_SESSION_KEY = "ezpos-last-session";

/**
 * POS terminals are shared. Held carts and receipt settings are persisted in
 * localStorage with global keys, so before the app renders we check whether
 * the previous localStorage session belonged to a different user/business
 * and clear them — otherwise the next cashier can list, restore, or destroy
 * the previous cashier's held basket.
 */
function enforceSessionScope(): void {
  const user = getSessionUser();
  const businessId = getActiveBusinessId();
  const locationId = getActiveLocationId();
  // Held carts are location-specific: switching stores must not leak carts
  // across locations of the same user.
  const currentScope =
    `u${user?.id ?? "unknown"}b${businessId}` +
    (locationId !== null ? `l${locationId}` : "");
  let previousScope: string | null = null;
  try {
    previousScope = localStorage.getItem(LAST_SESSION_KEY);
    localStorage.setItem(LAST_SESSION_KEY, currentScope);
  } catch {
    return; // localStorage unavailable — nothing persisted, nothing to leak.
  }
  // Legacy keys lacked the business. The location ID is globally unique
  // and was just validated against the selected membership. Preserve that
  // cashier's held carts on their first upgrade at this same counter.
  if (user?.id != null && locationId !== null && previousScope === `u${user.id}l${locationId}`) return;
  if (previousScope !== null && previousScope !== currentScope) {
    useHoldCartStore.getState().clearHoldCarts();
    useReceiptSettingsStore.getState().resetSettings();
  }
}

// `enabled` gates the startup data fetches on the session bootstrap: firing
// them without a restored token produces doomed 401s and redirect cascades.
export function useInitializeApp(enabled: boolean) {
  const { hasPermission } = usePermissions();
  const catalog = hasPermission("products.view");
  const customers = hasPermission("customers.view");
  useEffect(() => {
    if (!enabled) return;
    enforceSessionScope();
    // Sales history is only consumed by the Sales route. Loading every
    // invoice here competes with the stock and customer lists at checkout.
    // Non-checkout entry points load only their own queries.
    if (window.location.pathname !== "/") return;
    if (catalog) {
      void queryClient.prefetchQuery({
        queryKey: productKeys.selectOptions(),
        queryFn: fetchProductSelectOptions,
      });
      void queryClient.prefetchQuery({
        queryKey: productKeys.variantOptions(),
        queryFn: fetchProductVariantOptions,
      });
    }
    if (customers) {
      void queryClient.prefetchQuery({
        queryKey: customerKeys.list(),
        queryFn: fetchCustomersWithOfflineCache,
      });
    }
  }, [enabled, catalog, customers]);
}

import { useReceiptSettingsStore } from "../stores/useReceiptSettingsStore.js";

export function useReceiptBranding() {
  const shopName = useReceiptSettingsStore(state => state.settings.shopName);
  const logoUrl = useReceiptSettingsStore(state => state.settings.logoUrl ?? null);
  return { shopName, logoUrl };
}

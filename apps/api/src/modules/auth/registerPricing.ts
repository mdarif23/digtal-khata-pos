// Temporary A06 compatibility for callers using the original device API.
export {
  advancedEnabled, checkInstalledLines, checkPricing, nativeCoupon, nativeDiscount,
  nativeOverride, nativeQuantity, pricingEnabled,
} from "../pricing/registerPricing.js";
export { registerBundles } from "../pricing/registerBundles.js";

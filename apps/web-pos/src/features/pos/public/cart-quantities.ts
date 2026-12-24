import { cartQuantityByVariant } from "../bundleCart.js";
import { useCartStore } from "../stores/useCartStore.js";

export function currentCartQuantities() {
  return cartQuantityByVariant(useCartStore.getState().cart);
}

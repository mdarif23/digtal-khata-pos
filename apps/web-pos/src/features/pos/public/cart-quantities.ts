import { cartQuantityByVariant } from "../bundleCart.js";
import { useCartStore } from "../stores/useCartStore.js";

export function currentCartQuantities() {
  const { cart, pendingHold } = useCartStore.getState();
  return cartQuantityByVariant(pendingHold ? [...cart, ...pendingHold] : cart);
}

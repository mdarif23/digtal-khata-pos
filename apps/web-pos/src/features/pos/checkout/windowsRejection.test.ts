import { afterEach, expect, it, vi } from "vitest";
import { browserCheckout, session } from "./browser";
import { useCartStore } from "../stores/useCartStore";
import type { SavedCheckout } from "../offline/cartPersistence";
import type { CartType } from "../types/cart.types";

vi.mock("@/auth/sessionStore", () => ({ useSessionStore: { getState: () => ({ activeLocationId: null }) } }));
vi.mock("@/features/products/public/catalog.js", () => ({ readProductsCache: vi.fn(), productCatalogActions: {} }));
vi.mock("@/api/axios.js", () => ({ default: {} }));
vi.mock("../offline/offlineStore.js", () => ({ useOfflineStore: {} }));
vi.mock("@/lib/toast-utils.js", () => ({
  createEntityPromiseToast: ({ apiCall }: { apiCall: () => Promise<unknown> }) => apiCall(),
}));

afterEach(() => { vi.unstubAllGlobals(); });

function failedCheckout(status: number) {
  const finish = vi.fn().mockResolvedValue(undefined);
  const checkpointCart = vi.fn().mockReturnValue(true);
  vi.stubGlobal("ezposDesktop", { terminalId: 4, checkpointCart, freeze: vi.fn(), finish });
  const cart = [{ name: "Box", variants: [{ id: 4 }], quantity: 1 }] as CartType[];
  const key = "original-payment";
  useCartStore.setState({ cart, checkoutIdempotencyKey: key });
  const record = { ...session(), kind: "sale", version: 1,
    payload: { idempotencyKey: key, payments: [{ method: "cash", amount: 300 }] } } as SavedCheckout;
  const error = { isAxiosError: true, response: { status } };
  const flow = browserCheckout({
    cart, current: () => true, createSale: vi.fn().mockRejectedValue(error),
    status: vi.fn(), present: vi.fn(), drawer: vi.fn(),
  });
  return { flow, record, cart, key, error, finish, checkpointCart };
}

for (const path of ["legacy", "submit"] as const) {
  it(path + " retires only the rejected key and allows a new checkout without Clear Cart", async () => {
    const { flow, record, cart, key, error, finish, checkpointCart } = failedCheckout(409);
    await expect(flow[path](record)).rejects.toBe(error);
    expect(finish).toHaveBeenCalledExactlyOnceWith(key, false);
    expect(checkpointCart).toHaveBeenLastCalledWith(cart, null);
    expect(useCartStore.getState().cart).toBe(cart);
    useCartStore.getState().removeCartItem(4);
    useCartStore.getState().addToCart(cart[0]!);
    const fresh = useCartStore.getState().beginCheckout();
    expect(fresh).not.toBe(key);
    expect(useCartStore.getState().beginCheckout()).toBe(fresh);
  });

  it(path + " retains the key while the outcome or the journal is uncertain", async () => {
    const lost = failedCheckout(503);
    await expect(lost.flow[path](lost.record)).rejects.toBe(lost.error);
    expect(lost.finish).not.toHaveBeenCalled();
    expect(useCartStore.getState().beginCheckout()).toBe(lost.key);
    const unverified = failedCheckout(409);
    unverified.finish.mockRejectedValueOnce(Error("Verify this payment."));
    await expect(unverified.flow[path](unverified.record)).rejects.toThrow("Verify this payment.");
    expect(useCartStore.getState().beginCheckout()).toBe(unverified.key);
  });

  it(path + " ignores a late rejection for a different basket", async () => {
    const { flow, record, error, finish } = failedCheckout(422);
    finish.mockImplementationOnce(async () => {
      useCartStore.setState({ checkoutIdempotencyKey: "different-checkout" });
    });
    await expect(flow[path](record)).rejects.toBe(error);
    expect(useCartStore.getState().beginCheckout()).toBe("different-checkout");
  });
}

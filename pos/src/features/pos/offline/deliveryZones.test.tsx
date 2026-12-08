import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type PropsWithChildren } from "react";
import { useForm } from "react-hook-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSessionStore } from "../../../auth/sessionStore.js";
import { useCartTotals } from "../components/pos/CartItems.js";
import type { CartSchemaType } from "../schemas/cart.schema.js";
import { useCartStore } from "../stores/useCartStore.js";
import type { CartType } from "../types/cart.types.js";
import { loadCounterDeliveryZones } from "./deliveryZones.js";
import { useOfflineStore } from "./offlineStore.js";

const { catalog } = vi.hoisted(() => ({ catalog: new Map<string, unknown>() }));
vi.mock("./db.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./db.js")>(),
  cacheCatalog: async (store: string, scope: string, data: unknown) => { catalog.set(`${store}/${scope}`, data); },
  readCatalog: async (store: string, scope: string) => catalog.get(`${store}/${scope}`) ?? null,
}));

const zone = { id: 5, name: "Dhaka", storefrontName: "Counter", areas: ["Banani"], rate: 40, freeThreshold: 120 };
const product = {
  id: 11, name: "Rice", quantity: 1, unitPrice: 60, discount: null,
  variants: [{ id: 77, sellingPrice: 60 }],
} as CartType;

afterEach(() => {
  catalog.clear();
  useCartStore.setState({ cart: [] });
  useOfflineStore.setState({ online: true });
  useSessionStore.getState().clearSession();
  vi.restoreAllMocks();
});

describe("cached counter delivery zones", () => {
  it("uses only the signed-in cashier and business cache when disconnected", async () => {
    const fetchZones = vi.fn(async () => [zone]);
    expect(await loadCounterDeliveryZones("delivery-zones:7:8", fetchZones, true)).toEqual({ zones: [zone], fromCache: false });
    expect(await loadCounterDeliveryZones("delivery-zones:7:8", fetchZones, false)).toEqual({ zones: [zone], fromCache: true });
    expect(await loadCounterDeliveryZones("delivery-zones:7:9", fetchZones, false)).toEqual({ zones: [], fromCache: true });
    expect(await loadCounterDeliveryZones("delivery-zones:6:8", fetchZones, false)).toEqual({ zones: [], fromCache: true });
    expect(fetchZones).toHaveBeenCalledOnce();
  });

  it("adds the cached rate to the cart and waives it at the saved threshold", async () => {
    await loadCounterDeliveryZones("delivery-zones:7:8", async () => [zone], true);
    useSessionStore.setState({ businessId: 8, user: { id: 7 } });
    useCartStore.setState({ cart: [product] });
    useOfflineStore.setState({ online: false });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => {
      const form = useForm<CartSchemaType>({
        defaultValues: {
          discount: null, vatPercent: 0,
          delivery: { zoneId: 5, name: "Buyer", phone: "01700000001", address: "12/A Road, Dhaka" },
        },
      });
      return useCartTotals(form);
    }, { wrapper });
    await waitFor(() => expect(result.current).toMatchObject({
      deliveryFee: 40, cachedDeliveryFee: true, finalTotal: 100,
    }));
    act(() => useCartStore.setState({ cart: [{ ...product, quantity: 2 }] }));
    expect(result.current).toMatchObject({
      deliveryFee: 0, cachedDeliveryFee: true, finalTotal: 120,
    });
  });
});

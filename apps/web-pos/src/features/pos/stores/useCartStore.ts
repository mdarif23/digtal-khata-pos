import { wholePackages } from "@ezpos/pos-core";
import axios from "../../../api/axios.js";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  lineMatchesUnit,
  lineUnitId,
  type CartStore,
  type CartType,
  type SellUnitRef,
  type SwitchUnitResult,
} from "../types/cart.types.js";
import { HoldCartItems } from "@/features/pos/types/cart.types.js";
import {
  productCatalogActions,
  readProductsCache,
} from "@/features/products/public/catalog.js";
import { fetchSellUnits } from "../hooks/useSellUnits.js";
import { cartQuantityByVariant } from "../bundleCart.js";
import { useSessionStore } from "@/auth/sessionStore.js";

// Apply stock movements in base units across all selling units of a SKU.
// Release decreases only after every increase has succeeded.
export function applyBasketLines(
  original: CartStore["cart"],
  lines: ReturnType<typeof import("@ezpos/pos-core").reviewBasket>["lines"],
) {
  if (original !== useCartStore.getState().cart || lines.length !== original.length)
    throw Error("Basket changed. Reopen the editor.");
  const changes = new Map<number,number>();
  const next = original.flatMap((row,index)=>{
    const line = lines[index];
    if (line && line.quantity !== row.quantity &&
        (row.serialNumbers?.length || row.batchId || row.trackingType==="serial" || row.trackingType==="batch"))
      throw Error("Edit tracked quantities in the stock picker.");
    const id = row.variants[0]!.id!;
    const delta = ((line?.quantity ?? 0)-row.quantity)*(row.conversionFactor ?? 1);
    changes.set(id,(changes.get(id) ?? 0)+delta);
    return line ? [{...row,quantity:line.quantity,enteredQuantity:line.quantity,discount:line.discount ?? null}] : [];
  });
  const taken = new Map<number,number>();
  for (const [id,n] of changes) {
    if (n<=0) continue;
    if (!productCatalogActions.tryTakeVariantStock(id,n)) {
      for (const [key,amount] of taken) productCatalogActions.returnVariantStock(key,amount);
      throw Error("Not enough stock for these quantities.");
    }
    taken.set(id,n);
  }
  for (const [id,n] of changes) if (n<0) productCatalogActions.returnVariantStock(id,-n);
  useCartStore.setState({cart:next,checkoutIdempotencyKey:null});
}

/** Unit fields stamped onto every line so persisted carts are self-describing. */
function unitFieldsFor(unit: SellUnitRef | undefined, fallbackPrice: number) {
  if (unit && unit.uomConversionId != null) {
    return {
      uomConversionId: unit.uomConversionId,
      unitName: unit.unitName,
      unitAbbreviation: unit.unitAbbreviation,
      conversionFactor: unit.conversionFactor,
      unitPrice: unit.salePrice,
    };
  }
  return {
    uomConversionId: null,
    unitName: null,
    unitAbbreviation: null,
    conversionFactor: 1,
    unitPrice: unit ? unit.salePrice : fallbackPrice,
  };
}

// export const useCartStore = create(
//   persist(
//     (set) => ({
//       cart: [],
//       addToCart: (cartProduct) =>
//         set((state) => {
//           const exists = state.cart.find(
//             (p) => p.barcode === cartProduct.barcode
//           );
//           if (exists) {
//             return {
//               cart: state.cart.map((p) =>
//                 p.barcode === cartProduct.barcode
//                   ? { ...p, qty: (p.qty || 1) + 1 }
//                   : p
//               ),
//             };
//           }
//           return { cart: [...state.cart, { ...cartProduct, qty: 1 }] };
//         }),
//       addCartQty: (cartBarcode) => {
//         set((state) => {
//           return {
//             cart: state.cart.map((p) =>
//               p.barcode === cartBarcode ? { ...p, qty: p.qty + 1 } : p
//             ),
//           };
//         });
//       },
//       removeCartQty: (cartBarcode) => {
//         set((state) => {
//           return {
//             cart: state.cart
//               .map((p) =>
//                 p.barcode === cartBarcode ? { ...p, qty: p.qty - 1 } : p
//               )
//               .filter((p) => p.qty > 0),
//           };
//         });
//       },
//       removeCartItem: (cartBarcode) => {
//         set((state) => {
//           return {
//             cart: state.cart.filter((item) => item.barcode !== cartBarcode),
//           };
//         });
//       },
//       addCustomCartQty: (editQtyValue, cartBarcode) => {
//         set((state) => {
//           return {
//             cart: state.cart.map((p) =>
//               p.barcode === cartBarcode ? { ...p, qty: editQtyValue } : p
//             ),
//           };
//         });
//       },
//       resetCart: () => {
//         set(() => {
//           return {
//             cart: [],
//           };
//         });
//       },
//       addHoldItemsToCart: (holdItems) => {
//         set(() => {
//           return {
//             cart: holdItems,
//           };
//         });
//       },
//     }),
//     {
//       name: "cart-storage",
//     }
//   )
// );

// Tracked stock has one line per variant. Ordinary packs can coexist, but
// each previous conversion must still describe the stock we are about to reserve.
export function scanUnitConflict(
  cart: readonly CartType[], variantId: number, unitId: number | null, factor: number, tracked: boolean,
) {
  return cart.some(row => row.variants.some(v => v.id === variantId) &&
    (lineUnitId(row) === unitId ? (row.conversionFactor ?? 1) !== factor : tracked));
}

export const useCartStore = create<CartStore>((set, get) => ({
  cart: [],
  pendingHold: null,
  checkoutIdempotencyKey: null,
  belowMinimumReason: "",
  // One key per checkout attempt: retries of the SAME checkout reuse it so
  // the backend deduplicates; the next sale gets a fresh key.
  beginCheckout: () => {
    const existing = get().checkoutIdempotencyKey;
    if (existing) return existing;
    const key = crypto.randomUUID();
    set({ checkoutIdempotencyKey: key });
    return key;
  },
  clearCheckoutIdempotency: () => set({ checkoutIdempotencyKey: null }),
  addToCart: (product, unit, quantity) =>
    set((state) => {
      const variant = product.variants[0];
      if (!variant) {
        return state;
      }

      const unitId = unit?.uomConversionId ?? null;
      // Lines are keyed by (variant, unit): a Box line and a Pcs line of the
      // same variant coexist; re-adding the same unit increments ITS line.
      const exists = state.cart.find(
        (p) =>
          p.variants.some((v) => v.id === variant.id) &&
          lineUnitId(p) === unitId,
      );

      // Phase 4 (Feature 10-A): an explicit quantity (embedded weight) sets
      // the line amount instead of incrementing by one.
      const step = quantity ?? 1;

      if (exists) {
        // Repeated scale readings must satisfy checkout's three-decimal precision.
        const combined = Math.round((exists.quantity + step) * 1000) / 1000;
        return {
          cart: state.cart.map((item) =>
            item === exists
              ? {
                  ...item,
                  quantity: combined,
                  enteredQuantity: combined,
                }
              : item,
          ),
        };
      }
      return {
        cart: [
          //
          ...state.cart,
          {
            ...product,
            variants: [variant],
            quantity: step,
            enteredQuantity: step,
            ...unitFieldsFor(unit, Number(variant.sellingPrice)),
          },
        ],
      };
    }),
  removeCartItem: (id, uomConversionId) =>
    set((state) => ({
      cart: state.cart.filter(
        (p) =>
          !(
            p.variants.some((v) => v.id === id) &&
            lineMatchesUnit(p, uomConversionId)
          ),
      ),
    })),
  addCartQuantity: (id, uomConversionId) =>
    set((state) => ({
      cart: state.cart.map((p) => {
        if (
          p.variants.some((v) => v.id === id) &&
          lineMatchesUnit(p, uomConversionId)
        ) {
          return {
            ...p,
            quantity: p.quantity + 1,
            enteredQuantity: p.quantity + 1,
          };
        }
        return p;
      }),
    })),
  removeCartQuantity: (id, uomConversionId) =>
    set((state) => {
      return {
        cart: state.cart
          .map((p) =>
            p.variants.some((v) => v.id === id) &&
            lineMatchesUnit(p, uomConversionId)
              ? {
                  ...p,
                  quantity: p.quantity - 1,
                  enteredQuantity: p.quantity - 1,
                }
              : p,
          )
          .filter((p) => p.quantity > 0),
      };
    }),
  addCustomCartQuantity: (id, customCartQuantity, uomConversionId) =>
    set((state) => ({
      cart: state.cart.map((p) =>
        p.variants.some((v) => v.id === id) &&
        lineMatchesUnit(p, uomConversionId)
          ? { ...p, quantity: customCartQuantity, enteredQuantity: customCartQuantity }
          : p,
      ),
    })),
  switchLineUnit: (variantId, fromUomConversionId, unit) => {
    const state = get();
    const sourceIndex = state.cart.findIndex(
      (p) =>
        p.variants.some((v) => v.id === variantId) &&
        lineUnitId(p) === (fromUomConversionId ?? null),
    );
    if (sourceIndex === -1) {
      return { ok: false, reason: "line-not-found" } as const;
    }
    const source = state.cart[sourceIndex];
    if (!source) return { ok: false, reason: "line-not-found" } as const;
    const convertedQuantity = wholePackages(source.quantity, source.conversionFactor ?? 1, unit.conversionFactor);
    if (convertedQuantity === null) {
      return { ok: false, reason: "below-one-package" } as const;
    }

    // Merge into an existing target-unit line instead of leaving two.
    const targetIndex = state.cart.findIndex(
      (p, index) =>
        index !== sourceIndex &&
        p.variants.some((v) => v.id === variantId) &&
        lineUnitId(p) === (unit.uomConversionId ?? null),
    );

    let cart: CartType[];
    let merged: boolean;
    if (targetIndex !== -1) {
      merged = true;
      const target = state.cart[targetIndex];
      if (!target) return { ok: false, reason: "line-not-found" } as const;
      const nextQuantity = target.quantity + convertedQuantity;
      cart = state.cart
        .map((p, index) =>
          index === targetIndex
            ? { ...p, quantity: nextQuantity, enteredQuantity: nextQuantity }
            : p,
        )
        .filter((_, index) => index !== sourceIndex);
    } else {
      merged = false;
      cart = state.cart.map((p, index) =>
        index === sourceIndex
          ? {
              ...p,
              quantity: convertedQuantity,
              ...(window.ezposDesktop && (p.trackingType==="serial" || p.trackingType==="batch") &&
                {priceOverride:null,discount:null}),
              markdownId: null,
              enteredQuantity: convertedQuantity,
              uomConversionId: unit.uomConversionId,
              unitName: unit.unitName,
              unitAbbreviation: unit.unitAbbreviation,
              conversionFactor: unit.conversionFactor,
              unitPrice: unit.salePrice,
            }
          : p,
      );
    }
    set({ cart });
    return { ok: true, convertedQuantity, merged } as const;
  },
  replaceLineUnit: (variantId, fromUomConversionId, unit) =>
    set((state) => ({
      cart: state.cart.map((p) => {
        if (
          !(
            p.variants.some((v) => v.id === variantId) &&
            lineUnitId(p) === (fromUomConversionId ?? null)
          )
        ) {
          return p;
        }
        return {
          ...p,
          quantity: 1,
          enteredQuantity: 1,
          discount: null,
          priceOverride: null,
          markdownId: null,
          ...unitFieldsFor(unit, Number(p.variants[0]?.sellingPrice ?? 0)),
        };
      }),
    })),
  resetCart: (options) => {
    if (options?.restoreStock) {
      for (const item of get().cart) {
        const variantId = item.variants[0]?.id;
        const quantity = item.quantity * (item.conversionFactor ?? 1);
        if (variantId !== undefined && Number.isFinite(quantity) && quantity > 0) {
          productCatalogActions.returnVariantStock(variantId, quantity);
        }
      }
    }

    set({
      cart: [],
      // A fresh cart is a fresh checkout — never reuse the old sale's key.
      checkoutIdempotencyKey: null,
      belowMinimumReason: "",
    });
  },
  addHoldItemsToCart: async (holdItems, claim) => {
    if (get().cart.length || get().pendingHold) throw Error("Finish or hold the current basket first.");
    if (!holdItems.length || holdItems.some(line =>
      !line.variants[0]?.id || !(line.quantity > 0) || !((line.conversionFactor ?? 1) > 0)
    )) throw Error("Check the held items and try again.");

    // Claim the server hold only after the entire basket fits. A refresh
    // while the claim is pending must also account for this reservation.
    const reserved = new Map<number, number>();
    try {
      for (const [id, baseQty] of cartQuantityByVariant(holdItems)) {
        const quantity = Math.round(baseQty * 1000) / 1000;
        if (!productCatalogActions.tryTakeVariantStock(id, quantity)) {
          const name = holdItems.find(item => item.variants[0]?.id === id)?.name;
          throw Error(`Not enough stock for ${name ?? "this product"}. The basket is still on hold.`);
        }
        reserved.set(id, quantity);
      }
      set({ pendingHold: holdItems });
      await claim();
      if (get().cart.length) throw Error("Basket changed during retrieval. Check the hold before continuing.");
    } catch (error) {
      for (const [id, quantity] of reserved) productCatalogActions.returnVariantStock(id, quantity);
      set({ pendingHold: null });
      throw error;
    }
    set({ cart: holdItems, pendingHold: null, checkoutIdempotencyKey: null, belowMinimumReason: "" });
  },
  addDiscount: (variantId, discountValue, discountType, unit) => {
    set((state) => {
      // Older callers omit the unit. Only infer it for an unambiguous line.
      const matches = state.cart.filter(item =>
        item.variants.some(v => v.id === variantId) &&
        (unit === undefined || lineMatchesUnit(item, unit))
      );
      if (matches.length !== 1) return state;
      return {
        cart: state.cart.map((item) =>
          item === matches[0]
            ? {
                ...item,
                discount: { value: discountValue, type: discountType },
              }
            : item,
        ),
      };
    });
  },
  addSerialItem: (product, variantId, serials, scannedUnit) => {
    if (variantId === undefined || serials.length === 0) return false;
    const variant = product.variants.find((v) => v.id === variantId);
    if (!variant || new Set(serials).size !== serials.length) return false;

    const existing = get().cart.find((item) =>
      item.variants.some((v) => v.id === variantId),
    );
    const previousQuantity =
      existing?.serialNumbers?.length ?? existing?.quantity ?? 0;
    if (scannedUnit && existing && (scannedUnit.uomConversionId !== existing.uomConversionId ||
        scannedUnit.conversionFactor !== existing.conversionFactor)) return false;
    const factor = scannedUnit?.conversionFactor ?? (existing?.uomConversionId ? existing.conversionFactor : 1);
    if (!factor || !Number.isSafeInteger(factor) || factor<1 || serials.length%factor!==0) return false;
    const quantityDelta = serials.length - previousQuantity;
    if (
      quantityDelta > 0 &&
      !productCatalogActions.tryTakeVariantStock(variantId, quantityDelta)
    ) {
      return false;
    }
    if (quantityDelta < 0) {
      productCatalogActions.returnVariantStock(variantId, -quantityDelta);
    }

    set((state) => {
      const exists = state.cart.some((item) =>
        item.variants.some((v) => v.id === variantId),
      );
      if (exists) {
        return {
          cart: state.cart.map((item) =>
            item.variants.some((v) => v.id === variantId)
              ? {
                  ...item,
                  serialNumbers: serials,
                  quantity: serials.length/factor,
                  ...(existing?.uomConversionId && {enteredQuantity:serials.length/factor}),
                }
              : item,
          ),
        };
      }

      return {
        cart: [
          ...state.cart,
          {
            ...product,
            variants: [variant],
            quantity: serials.length/factor,
            serialNumbers: serials,
            ...(scannedUnit && {uomConversionId:scannedUnit.uomConversionId, unitName:scannedUnit.unitName,
              unitAbbreviation:scannedUnit.unitAbbreviation, enteredQuantity:serials.length/factor,
              conversionFactor:factor, unitPrice:scannedUnit.salePrice}),
          },
        ],
      };
    });
    return true;
  },
  setLinePriceOverride: (variantId, uomConversionId, override) =>
    set((state) => ({
      cart: state.cart.map((item) =>
        item.variants.some((v) => v.id === variantId) &&
        lineMatchesUnit(item, uomConversionId)
          ? { ...item, priceOverride: override }
          : item,
      ),
    })),
  /** P3 Phase 2 (F.1): attach / clear a manual batch selection on a line. */
  setLineBatch: (variantId, batch, uomConversionId = null) =>
    set((state) => ({
      cart: state.cart.map((item) =>
        item.variants.some((v) => v.id === variantId) && lineUnitId(item) === uomConversionId
          ? {
              ...item,
              batchId: batch?.id ?? null,
              batchScan: batch?.batchScan ?? null,
              markdownId: item.uomConversionId ? null : batch?.markdownId ?? null,
              batchNumber: batch?.batchNumber ?? null,
            }
          : item,
      ),
    })),
  setBelowMinimumReason: (reason) => set({ belowMinimumReason: reason }),
}));

interface HoldCartStore {
  holdCartItems: HoldCartItems[];
  /** Server-backed: any authorized register at this location can retrieve. */
  holdCart: (items: CartType[]) => Promise<boolean>;
  removeHoldCart: (id: number) => Promise<boolean>;
  clearHoldCarts: () => Promise<void>;
  refreshHolds: () => Promise<void>;
}

/** Slim, serializable hold snapshot sent to the server. */
interface HeldItemPayload {
  basketPricing?: import("@ezpos/pos-core").BasketPricing;
  variantId: number;
  /** P3 Phase 2 (F.2): manual batch selection (null = FEFO default). */
  batchId?: number | null;
  /** Quantity in the SELECTED unit (see enteredQuantity). */
  quantity: number;
  discount?: { type: "percentage" | "fixed"; value: number } | null;
  serialNumbers?: string[];
  batchNumber?: string | null;
  productName: string;
  /** Packaging-unit selling: null = base unit. */
  uomConversionId?: number | null;
  /** Quantity in the selected unit (mirrors quantity). */
  enteredQuantity?: number;
  /** U2: the packaging factor at hold time — lets a resume convert to
   * base when the packaging unit was deactivated since the hold. */
  conversionFactor?: number | null;
}

interface HeldSaleRow {
  id: number;
  name: string;
  items: HeldItemPayload[];
  createdAt: string;
  heldByName: string | null;
}

async function fetchHeldRows(): Promise<HeldSaleRow[]> {
  const res = await axios.get<{ data: HeldSaleRow[] }>("/held-sales");
  return res.data.data ?? [];
}

/**
 * Shared held sales (Module 1 / Module 11): holds live on the SERVER per
 * business+location, so any authorized cashier at any register can retrieve
 * them — the old localStorage holds were invisible across devices. Prices
 * and stock are re-validated at sale time; on resume the cart is rebuilt
 * from LIVE catalog data (stale/deleted products are reported, never
 * silently dropped).
 */
export const useHoldCartStore = create<HoldCartStore>()((set, get) => ({
  holdCartItems: [],

  refreshHolds: async () => {
    try {
      const rows = await fetchHeldRows();
      set({
        holdCartItems: rows.map((row) => ({
          id: row.id,
          name: row.name,
          time: `${new Date(row.createdAt).toLocaleTimeString()}${
            row.heldByName ? ` · ${row.heldByName}` : ""
          }`,
          pricing:row.items[0]?.basketPricing,
          // items are the slim payloads; reconstruction happens on resume.
          items: row.items.map((item) => ({
            ...item,
            variants: [],
            quantity: item.quantity,
            serialNumbers: item.serialNumbers ?? [],
          })) as unknown as CartType[],
        })),
      });
    } catch {
      // Network down — keep whatever is displayed; retry on next open.
    }
  },

  holdCart: async (items) => {
    if (items.length === 0) return false;
    const payload = {
      items: items.map((item) => ({
        variantId: item.variants[0]?.id ?? 0,
        quantity: item.quantity,
        discount: item.discount ?? null,
        serialNumbers: item.serialNumbers ?? undefined,
        productName: item.name,
        uomConversionId: item.uomConversionId ?? null,
        enteredQuantity: item.enteredQuantity ?? item.quantity,
        conversionFactor: item.conversionFactor ?? null,
        batchId: item.batchId ?? null,
      })),
    };
    try {
      await axios.post("/held-sales", payload);
      await get().refreshHolds();
      return true;
    } catch {
      return false;
    }
  },

  removeHoldCart: async (id) => {
    try {
      const { data } = await axios.delete<{ data: { deleted: boolean } }>(`/held-sales/${id}`);
      set((state) => ({
        holdCartItems: state.holdCartItems.filter((c) => c.id !== id),
      }));
      return data?.data?.deleted === true;
    } catch {
      await get().refreshHolds();
      return false;
    }
  },

  clearHoldCarts: async () => {
    const ids = get().holdCartItems.map((c) => c.id);
    await Promise.all(ids.map((id) => axios.delete(`/held-sales/${id}`).catch(() => null)));
    await get().refreshHolds();
  },
}));

/**
 * Rebuilds resumable cart lines from a held sale's slim snapshot using LIVE
 * product data. Returns the lines plus any product names that could not be
 * resolved (deleted/unavailable) — the caller reports them instead of
 * silently dropping money.
 *
 * Packaging-unit lines (uomConversionId) are re-derived from the LIVE
 * sell-units of each variant (price/factor refresh; holds re-price on
 * resume). If a conversion no longer exists — or sell-units cannot be
 * fetched (offline) — the item falls back to the BASE unit line with its
 * entered quantity: resume never breaks, the server re-validates stock and
 * prices at sale time.
 */
export async function resumeHeldItems(
  slimItems: {
    variantId: number;
    quantity: number;
    discount?: { type: "percentage" | "fixed"; value: number } | null;
    serialNumbers?: string[];
    productName: string;
    uomConversionId?: number | null;
    enteredQuantity?: number;
    batchId?: number | null;
    conversionFactor?: number | null;
  }[],
): Promise<{ lines: CartType[]; missing: string[] }> {
  const products = [...readProductsCache()];
  const lines: CartType[] = [];
  const missing: string[] = [];

  // One sell-units lookup per distinct variant, in parallel; failures fall
  // back to base lines below rather than failing the resume.
  const unitsByVariant = new Map<
    number,
    Awaited<ReturnType<typeof fetchSellUnits>>["units"]
  >();
  const locationId = useSessionStore.getState().activeLocationId;
  await Promise.all(
    [...new Set(slimItems.map((item) => item.variantId))].map(
      async (variantId) => {
        if (!products.some(row => row.variants.some(v => v.id === variantId))) {
          const { findCatalogVariant } = await import("@/features/products/public/register-catalog.js");
          const product = await findCatalogVariant(variantId).catch(() => undefined);
          if (product) products.push(product);
        }
        if (!slimItems.some(i => i.variantId === variantId && i.uomConversionId != null)) return;
        try {
          const data = await fetchSellUnits(variantId, locationId);
          unitsByVariant.set(variantId, data.units);
        } catch {
          // Offline / conversion table unavailable — base-unit fallback.
        }
      },
    ),
  );

  for (const item of slimItems) {
    const product = products.find((p) =>
      p.variants.some((v) => v.id === item.variantId),
    );
    if (!product) {
      missing.push(item.productName);
      continue;
    }
    const variant = product.variants.find((v) => v.id === item.variantId)!;
    // Held quantity is in ENTERED units (2 = two boxes on a Box hold).
    const enteredQuantity = item.enteredQuantity ?? item.quantity;
    const heldUnit =
      item.uomConversionId != null
        ? unitsByVariant
            .get(item.variantId)
            ?.find((unit) => unit.uomConversionId === item.uomConversionId)
        : undefined;

    if (heldUnit) {
      lines.push({
        ...product,
        variants: [variant],
        quantity: enteredQuantity,
        enteredQuantity,
        discount: item.discount ?? null,
        serialNumbers: item.serialNumbers ?? [],
        batchId: item.batchId ?? null,
        uomConversionId: heldUnit.uomConversionId,
        unitName: heldUnit.unitName,
        unitAbbreviation: heldUnit.unitAbbreviation,
        conversionFactor: heldUnit.conversionFactor,
        unitPrice: heldUnit.salePrice,
      });
    } else if (item.uomConversionId != null && (item.conversionFactor ?? 0) > 0) {
      // U2: the packaging unit no longer resolves (deactivated since the
      // hold, or sell-units unavailable). The stored factor converts the
      // entered quantity honestly into a BASE line — the old fallback
      // reinterpreted "2 Box @ ৳1,500" as "2 Pcs @ ৳125" silently.
      const factor = item.conversionFactor!;
      const baseQuantity = Math.round(enteredQuantity * factor * 1000) / 1000;
      lines.push({
        ...product,
        variants: [variant],
        quantity: baseQuantity,
        enteredQuantity: baseQuantity,
        discount: item.discount ?? null,
        serialNumbers: item.serialNumbers ?? [],
        batchId: item.batchId ?? null,
        uomConversionId: null,
        unitName: null,
        unitAbbreviation: null,
        conversionFactor: 1,
        unitPrice: Number(variant.sellingPrice),
      });
    } else {
      lines.push({
        ...product,
        variants: [variant],
        quantity: enteredQuantity,
        enteredQuantity,
        discount: item.discount ?? null,
        serialNumbers: item.serialNumbers ?? [],
        batchId: item.batchId ?? null,
        uomConversionId: null,
        unitName: null,
        unitAbbreviation: null,
        conversionFactor: 1,
        unitPrice: Number(variant.sellingPrice),
      });
    }
  }
  // A deactivated pack can fall back to the same base unit as another
  // held line. Quantity controls address (variant, unit), so leaving both
  // rows would change two quantities for one stock reservation.
  const unique = new Map<string, CartType>();
  for (const line of lines) {
    const key = `${line.variants[0]!.id}:${lineUnitId(line) ?? "base"}`;
    const previous = unique.get(key);
    if (!previous) {
      unique.set(key, line);
      continue;
    }
    if ([previous, line].some(row => row.discount || row.serialNumbers?.length || row.batchId)) {
      throw Error("A held package changed. Check its discounts or tracking before resuming. The basket is still on hold.");
    }
    const quantity = Math.round((previous.quantity + line.quantity) * 1000) / 1000;
    unique.set(key, { ...previous, quantity, enteredQuantity: quantity });
  }
  return { lines: [...unique.values()], missing };
}

// ---------------------------------------------------------------------------
// Active-cart persistence (Module 1.5 / Module 10): the cart writes through
// to IndexedDB (debounced) on every change and is restored at session
// bootstrap — a refresh or crash no longer destroys a checkout in progress.
// The checkout idempotency key persists WITH the cart, so a post-crash
// retry still reuses the same key and cannot double-charge.
// ---------------------------------------------------------------------------
import {
  loadPersistedCart,
  persistCartDebounced,
} from "../offline/cartPersistence.js";

import { restoredDraft } from "../offline/desktopDraft.js";

useCartStore.subscribe((state,prev) => {
  if(window.ezposDesktop && state.cart===prev.cart && state.checkoutIdempotencyKey===prev.checkoutIdempotencyKey)return;
  persistCartDebounced(state.cart, state.checkoutIdempotencyKey);
});

/**
 * Restores the persisted cart once per session, called from the session
 * bootstrap AFTER the offline scope is bound. Only fills an empty cart —
 * an in-flight cart (e.g. restored by another path) is never overwritten.
 */
export async function restorePersistedCart(): Promise<void> {
  const current = useCartStore.getState();
  if (current.cart.length > 0) return;
  const persisted = await loadPersistedCart();
  if (!persisted || persisted.cart.length === 0 || useCartStore.getState().cart.length > 0) return;
  if(!persisted.checkoutIdempotencyKey)restoredDraft();
  useCartStore.setState({
    cart: persisted.cart,
    checkoutIdempotencyKey: persisted.checkoutIdempotencyKey,
  });
}

import api from "@/api/axios.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { PackageSearch } from "lucide-react";
import { buildVariantName } from "@/lib/variantDisplay";
import { ProductHeader } from "./ProductHeader";
import { scanUnitConflict, useCartStore } from "@/features/pos/stores/useCartStore";
import {
  useProductSelectOptionsQuery,
  type ProductSelectOptions,
} from "@/features/products/hooks/useProductOptions.js";

const EMPTY_SELECT_OPTIONS: ProductSelectOptions = {
  brands: [],
  categories: [],
  suppliers: [],
  units: [],
};
import {
  productCatalogActions,
} from "@/features/products/hooks/useProducts.js";
import { findCatalogVariant, lookupRegisterBarcode, useCatalogPage } from "@/features/products/hooks/useCatalogPage.js";

const EMPTY_PRODUCT_LIST: ProductType[] = [];
import { ProductCard } from "../../../../components/common/ProductCard";
import { ShowVariants } from "../../../../components/common/ShowVariants";
import { SerialPickerDialog } from "./SerialPickerDialog";
import {
  ProductType,
  ProductVariantType,
} from "@/features/products/product.schema";
import { toast } from "@/components/ui/toast";
import { cartQuantityByVariant } from "@/features/pos/bundleCart.js";
import { checkAllowance } from "@/features/pos/offline/allocations.js";
import { readVariantBatches } from "@/features/pos/offline/catalog.js";
import type { LookupMatch, LookupResponse } from "@/features/barcodes/barcode.api";
import {
  parseEmbeddedBarcode,
  validateCheckDigit,
  DEFAULT_EMBEDDED_CONFIG,
} from "@/features/barcodes/scanning/embeddedBarcode";
import { useBarcodeScanner } from "@/features/barcodes/scanning/useBarcodeScanner";
import { BarcodeScanFeedback } from "@/features/barcodes/scanning/BarcodeScanFeedback";
import {
  getScannedUnit,
} from "@/features/barcodes/scanning/catalogLookup";
import {
  resolveDefaultSaleUnit,
} from "@/features/pos/hooks/useSellUnits";

type ActiveSerialProduct = {
  scannedUnit?: import("../../types/cart.types").SellUnitRef;
  product: ProductType;
  variantId: number | undefined;
};

import { WindowsStockAge } from "./WindowsRecovery.js";

const EMPTY_SERIALS: string[] = [];

async function checkOfflineCart(variantId: number, baseQuantity: number) {
  const alreadyHeld = cartQuantityByVariant(useCartStore.getState().cart).get(variantId) ?? 0;
  return checkAllowance(variantId, alreadyHeld + baseQuantity);
}

export function ProductList({
  scannerEnabled = true,
}: {
  scannerEnabled?: boolean;
}) {
  // P3-002: selector subscription — the whole-grid form re-renders on
  // every cart keystroke otherwise.
  const addToCart = useCartStore((s) => s.addToCart);
  const productSelectOptions =
    useProductSelectOptionsQuery().data ?? EMPTY_SELECT_OPTIONS;
  const [searchProducts, setSearchProducts] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [activeSerialProduct, setActiveSerialProduct] =
    useState<ActiveSerialProduct | null>(null);

  const catalog = useCatalogPage({ search: searchProducts, categoryId: selectedCategory, status: "active" }, true);
  const products = catalog.data ?? EMPTY_PRODUCT_LIST;
  const filteredProducts = products.filter(row => row.status !== "draft" && row.status !== "inactive");
  const activeCategories = productSelectOptions.categories.filter(
    (category) => category.status === "active",
  );

  /**
   * Grid click → default sale unit. A plain click adds the server's
   * default sale unit (often the base unit — identical to the old
   * behavior); sell-units are fetched lazily here and cached. When they
   * cannot be fetched (offline), the base-unit line is added exactly as
   * before packaging-unit selling existed.
   */
  const handleAdd = useCallback(
    async (product: ProductType) => {
      const variant = product.variants[0];
      if (!variant || variant.id === undefined) {
        return false;
      }
      const unit = await resolveDefaultSaleUnit(variant.id);
      const baseQuantity = unit?.conversionFactor ?? 1;
      if (!navigator.onLine) {
        const allowance = await checkOfflineCart(variant.id, baseQuantity);
        if (!allowance.allowed) {
          toast.add({ type: "error", description: allowance.reason, priority: "high" });
          return false;
        }
      }
      // P3 Phase 2 (D10): offline batch selling requires cached batch truth —
      // a batch line without it is blocked (mirrors the serial hard block).
      // The FEFO-first cached batch attaches automatically; the cashier can
      // re-pick from the cached list on the cart line.
      if (!navigator.onLine && product.trackingType === "batch") {
        const cached = await readVariantBatches(variant.id ?? 0);
        if (!cached || cached.length === 0) {
          toast.add({
            type: "error",
            description: `${product.name}: no cached batch info offline.`,
            priority: "high",
          });
          return false;
        }
        if (
          !productCatalogActions.tryTakeVariantStock(variant.id, baseQuantity)
        ) {
          toast.add({
            type: "error",
            description: `${product.name}: not enough stock available.`,
            priority: "high",
          });
          return false;
        }
        addToCart(product, unit ?? undefined);
        const first = cached[0]!;
        useCartStore
          .getState()
          .setLineBatch(variant.id, { id: first.id, batchNumber: first.batchNumber });
        return true;
      }
      if (!productCatalogActions.tryTakeVariantStock(variant.id, baseQuantity)) {
        toast.add({
          type: "error",
          description: `${product.name}: not enough stock available.`,
          priority: "high",
        });
        return false;
      }
      addToCart(product, unit ?? undefined);
      return true;
    },
    [addToCart],
  );

  /**
   * Module scan handler — the scanner service only IDENTIFIES a barcode;
   * every sales business rule (catalog row, stock gate, serial tracking)
   * lives here. Throwing surfaces the failure as an error scan.
   */
  const handleResolved = useCallback(
    async (match: LookupMatch) => {
      const findRow = (catalog: ProductType[]) =>
        catalog
          .flatMap((product) =>
            product.variants.map((variant) => ({ product, variant })),
          )
          .find(({ variant }) => variant.id === match.variantId);

      const matchProduct = await findCatalogVariant(match.variantId);
      const row = findRow(matchProduct ? [matchProduct] : []);
      if (!row) {
        throw new Error(`${match.productName} is not in the loaded catalog.`);
      }

      const { product, variant } = row;
      // A match with a sell unit means ONE PACKAGE of that unit (1 Box);
      // its barcode is not the piece barcode.
      const scannedUnit = getScannedUnit(match);
      const baseUnitsPerScan = scannedUnit?.conversionFactor ?? 1;
      // A register can retain a product page while the owner changes how it is sold.
      if (window.ezposDesktop && ((embeddedWeightRef.current != null &&
          (variant.soldByWeight !== true || scannedUnit != null)) ||
          (match.trackingType ?? "none") !== (product.trackingType ?? "none"))) {
        throw Error("Product settings changed. Refresh the register before scanning again.");
      }
      // Phase 4 (Feature 10-A): embedded WEIGHT — the parsed value is the
      // quantity in base units for weight-sold variants.
      const weightQuantity =
        scannedUnit == null && variant.soldByWeight === true
          ? (embeddedWeightRef.current ?? 0)
          : null;
      const quantity = weightQuantity && weightQuantity > 0 ? weightQuantity : baseUnitsPerScan;
      if (variant.id == null || variant.quantity < quantity) throw new Error(`${product.name} is out of stock.`);
      if (window.ezposDesktop && scanUnitConflict(useCartStore.getState().cart, variant.id,
          scannedUnit?.conversionId ?? null, baseUnitsPerScan,
          product.trackingType === "serial" || product.trackingType === "batch"))
        throw Error("Review the existing selling unit before scanning another package.");
      if (product.trackingType === "serial") {
        setSearchProducts("");
        setActiveSerialProduct({ product, variantId: variant.id,
          ...(window.ezposDesktop && scannedUnit && {scannedUnit:{
            ...scannedUnit,uomConversionId:scannedUnit.conversionId}}) });
        return;
      }
      if (!navigator.onLine) {
        const allowance = await checkOfflineCart(variant.id, quantity);
        if (!allowance.allowed) throw new Error(allowance.reason);
      }
      const reserve = () => {
        if (!productCatalogActions.tryTakeVariantStock(match.variantId, quantity)) {
          throw new Error(`${product.name} is out of stock.`);
        }
      };
      // P3 Phase 2 (D10): offline batch scans need cached batch truth and
      // auto-attach the FEFO-first cached batch (server re-validates at sync).
      if (!navigator.onLine && product.trackingType === "batch") {
        const cached = await readVariantBatches(variant.id ?? 0);
        if (!cached || cached.length === 0) {
          setSearchProducts("");
          throw new Error(
            `${product.name}: no cached batch info offline.`,
          );
        }
        reserve();
        const batchVariantName = buildVariantName(product.name, variant.options);
        addToCart(
          { ...product, name: batchVariantName, variants: [variant] },
          scannedUnit
            ? {
                uomConversionId: scannedUnit.conversionId,
                unitName: scannedUnit.unitName,
                unitAbbreviation: scannedUnit.unitAbbreviation,
                conversionFactor: scannedUnit.conversionFactor,
                salePrice: scannedUnit.salePrice,
              }
            : undefined,
          weightQuantity && weightQuantity > 0 ? weightQuantity : undefined,
        );
        useCartStore
          .getState()
          .setLineBatch(variant.id ?? 0, { id: cached[0]!.id, batchNumber: cached[0]!.batchNumber });
        setSearchProducts("");
        toast.add({
          description: `${batchVariantName} ← batch ${cached[0]!.batchNumber} added.`,
        });
        return;
      }

      const variantName = buildVariantName(product.name, variant.options);
      reserve();
      if (weightQuantity !== null && weightQuantity > 0) {
        addToCart({ ...product, name: variantName, variants: [variant] }, undefined, weightQuantity);
        embeddedWeightRef.current = null;
        setSearchProducts("");
        toast.add({ description: `${variantName} × ${weightQuantity} added.` });
        return;
      }
      addToCart(
        { ...product, name: variantName, variants: [variant] },
        scannedUnit
          ? {
              uomConversionId: scannedUnit.conversionId,
              unitName: scannedUnit.unitName,
              unitAbbreviation: scannedUnit.unitAbbreviation,
              conversionFactor: scannedUnit.conversionFactor,
              salePrice: scannedUnit.salePrice,
            }
          : undefined,
      );
      setSearchProducts("");
      toast.add({ description: `${variantName} added to cart.` });
    },
    [addToCart],
  );

  const lookup = lookupRegisterBarcode;

  // Phase 4 (Feature 10-B): embedded price/weight barcodes — parse first,
  // fall back to normal identification when the shape doesn't match. The
  // parsed weight travels to handleResolved via a side channel (lookup
  // responses are typed without it).
  const embeddedWeightRef = useRef<number | null>(null);
  // Business-configurable embedded barcode shape (pos-settings), falling
  // back to the default while it loads.
  const [embeddedConfig, setEmbeddedConfig] = useState(DEFAULT_EMBEDDED_CONFIG);
  useEffect(() => {
    api
      .get<{ data: { embeddedBarcode: Record<string, unknown> | null } }>("/pos-settings")
      .then((res) => {
        const config = res.data.data.embeddedBarcode;
        if (!config) return;
        setEmbeddedConfig({
          prefixes: config.prefixes as string[],
          pluLength: Number(config.pluLength),
          valueLength: Number(config.valueLength),
          decimals: Number(config.decimals),
          mode: config.mode as "weight" | "price",
          hasCheckDigit: config.hasCheckDigit === true,
        });
      })
      .catch(() => undefined);
  }, []);
  const resolveScan = useCallback(
    async (barcode: string) => {
      // N1-01: parse with the BUSINESS-CONFIGURED shape (pos-settings), not
      // the built-in default — stores with different prefixes/lengths could
      // never scan their scale labels at all. Throwing surfaces an error
      // scan with the message.
      if (window.ezposDesktop?.advanced && navigator.onLine) {
        embeddedWeightRef.current=null;
        const {data}=await api.post<{data:LookupResponse & {weight?:number}}>("/auth/device/register/lookup",
          {action:"barcode",barcode});
        embeddedWeightRef.current=data.data.weight??null;
        return data.data;
      }
      const embedded = parseEmbeddedBarcode(barcode, embeddedConfig);
      if (embedded) {
        if (embeddedConfig.mode === "price") {
          // The value segment carries MONEY, not weight — ringing it as
          // weight would charge the wrong amount. Refuse loudly instead of
          // silently misringing.
          embeddedWeightRef.current = null;
          throw new Error(
            "Price-embedded labels are not supported at the register yet — ring the item manually with a price override.",
          );
        }
        if (embeddedConfig.hasCheckDigit && !validateCheckDigit(barcode)) {
          embeddedWeightRef.current = null;
          throw new Error(
            "Scale barcode failed its check digit — rescan the label.",
          );
        }
        const match = await lookup(embedded.lookupBarcode);
        embeddedWeightRef.current = embedded.value;
        return match;
      }
      embeddedWeightRef.current = null;
      return lookup(barcode);
    },
    [lookup, embeddedConfig],
  );

  const scanner = useBarcodeScanner({
    capture: "window",
    enabled: scannerEnabled,
    lookup: resolveScan,
    onResolve: handleResolved,
  });

  // Scan outcome → toast (spec §16: never silently ignore failed scans).
  const lastHandledEventId = useRef(0);
  useEffect(() => {
    const event = scanner.state.last;
    if (!event || event.id <= lastHandledEventId.current) return;
    lastHandledEventId.current = event.id;
    if (event.status === "not_found") {
      toast.add({
        type: "error",
        description: "No product matches that name, SKU, or barcode.",
      });
    } else if (event.status === "ambiguous") {
      toast.add({
        type: "error",
        description: event.detail ?? "That barcode matches more than one product.",
        priority: "high",
      });
    } else if (event.status === "error") {
      toast.add({
        type: "error",
        description: event.detail ?? "Scan failed.",
        priority: "high",
      });
    }
  }, [scanner.state.last]);

  // Search-box Enter: exact codes go straight to the scanner; product-name
  // searches stay a filter (typing search + Enter must not error-toast when
  // the as-you-type list already shows results).
  const handleSearchEnter = (text: string) => {
    const query = text.trim().toLowerCase();
    if (!query) return;
    const isExactCode = products.some((product) =>
      product.variants.some(
        (variant) =>
          variant.barcode?.trim().toLowerCase() === query ||
          variant.sku.trim().toLowerCase() === query,
      ),
    );
    if (isExactCode) {
      scanner.handleScan(text);
      return;
    }
    const nameHits = products.some((product) =>
      product.name.toLowerCase().includes(query),
    );
    if (nameHits && filteredProducts.length > 0) return;
    scanner.handleScan(text);
  };

  const openSerialPicker = (
    product: ProductType,
    variant: ProductVariantType,
  ) => {
    setActiveSerialProduct({ product, variantId: variant.id });
  };

  const activeSerialVariantId = activeSerialProduct?.variantId;
  const selectedSerials =
    useCartStore(
    (state) =>
      state.cart.find((item) =>
        item.variants.some((variant) => variant.id === activeSerialVariantId),
      )?.serialNumbers,
    ) ?? EMPTY_SERIALS;

  return (
    <>
      <ProductHeader
        searchProducts={searchProducts}
        setSearchProducts={setSearchProducts}
        onScan={handleSearchEnter}
      />
      <BarcodeScanFeedback
        state={scanner.state}
        className="shrink-0 px-4 pt-2 sm:px-5"
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-muted-foreground">
            Products
          </h2>
          {window.ezposDesktop && !catalog.isPending &&
            <WindowsStockAge checkedAt={catalog.checkedAt} failed={catalog.isError} />}
          <span
            className="whitespace-nowrap text-xs text-muted-foreground"
            aria-live="polite"
          >
            {catalog.isPending ? "Loading catalog…" : filteredProducts.length}
          </span>
        </div>
        {/* Commercial pattern: category chips, one tap — the dropdown needed
            two taps and hid the category overview. Same filter state. */}
        <div
          className="mb-3 flex gap-1.5 overflow-x-auto pb-1"
          role="group"
          aria-label="Filter products by category"
        >
          <button
            type="button"
            onClick={() => setSelectedCategory("all")}
            aria-pressed={selectedCategory === "all"}
            className={`whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              selectedCategory === "all"
                ? "border-primary bg-primary text-primary-foreground"
                : "bg-background text-muted-foreground hover:bg-muted"
            }`}
          >
            All categories
          </button>
          {activeCategories.map((category) => {
            const active = selectedCategory === String(category.value);
            return (
              <button
                key={category.value}
                type="button"
                onClick={() => setSelectedCategory(String(category.value))}
                aria-pressed={active}
                className={`whitespace-nowrap rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "bg-background text-muted-foreground hover:bg-muted"
                }`}
              >
                {category.label}
              </button>
            );
          })}
        </div>
        {(catalog.hasNext || catalog.pageNumber > 1) && (
          <nav aria-label="Product pages" className="mb-3 flex items-center justify-between gap-2 text-sm">
            <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={catalog.pageNumber === 1}
              onClick={catalog.previous}>Previous</button>
            <span aria-live="polite">Page {catalog.pageNumber}</span>
            <button type="button" className="rounded border px-3 py-2 disabled:opacity-50" disabled={!catalog.hasNext}
              onClick={catalog.next}>Next</button>
          </nav>
        )}
        {catalog.isPending ? (
          <div role="status" className="space-y-3 rounded-xl border p-4">
            <p className="text-sm text-muted-foreground">Loading stock…</p>
          </div>
        ) : catalog.isError && !catalog.data ? (
          <button type="button" className="rounded border p-3" onClick={() => void catalog.refetch()}>Catalog unavailable. Retry</button>
        ) : filteredProducts.length === 0 ? (
          <div className="flex min-h-64 flex-col items-center justify-center rounded-xl border border-dashed bg-muted/20 px-6 text-center">
            <PackageSearch className="mb-3 size-10 text-muted-foreground" />
            <h3 className="font-medium">No products found</h3>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              {selectedCategory !== "all" && !searchProducts.trim()
                ? "There are no products in this category."
                : "Try a different search or category."}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2 sm:gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
            {filteredProducts.map((product) => {
              const defaultVariant = product.variants.find(
                (variant) => variant.isDefault,
              );
              if (!defaultVariant) return null;

              return product.hasVariants ? (
                <ShowVariants
                  type="sale"
                  key={product.id}
                  product={product}
                  handleAdd={handleAdd}
                  defaultVariant={defaultVariant}
                />
              ) : (
                <ProductCard
                  type="sale"
                  key={product.id}
                  product={product}
                  handleAdd={handleAdd}
                  defaultVariant={defaultVariant}
                  onSerialClick={(selectedProduct) =>
                    openSerialPicker(selectedProduct, defaultVariant)
                  }
                />
              );
            })}
          </div>
        )}
      </div>

      {activeSerialProduct && (
        <SerialPickerDialog
          variantId={activeSerialProduct.variantId}
          selected={selectedSerials}
          serialDialogOpen
          setSerialDialogOpen={(open) => {
            if (!open) setActiveSerialProduct(null);
          }}
          onConfirm={(serials) => {
            const added = useCartStore
              .getState()
              .addSerialItem(
                activeSerialProduct.product,
                activeSerialProduct.variantId,
                serials,
                activeSerialProduct.scannedUnit,
              );
            if (!added) {
              toast.add({
                type: "error",
                description: activeSerialProduct.scannedUnit ? "Select complete packs and check available stock." : "Not enough stock available for this product.",
                priority: "high",
              });
              return false;
            }
            toast.add({
              description: `${activeSerialProduct.product.name} added to cart.`,
            });
            setActiveSerialProduct(null);
            return true;
          }}
        />
      )}
    </>
  );
}

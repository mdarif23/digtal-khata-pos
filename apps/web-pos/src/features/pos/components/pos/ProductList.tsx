import api from "@/api/axios.js";
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { dialogBlocksShortcut } from "../../hotkeys/hotkeyBus";
import { productCatalogScope } from "../../public/catalog-scope";
import { PackageSearch } from "lucide-react";
import { buildVariantName } from "@/lib/variantDisplay";
import { ProductHeader } from "./ProductHeader";
import { scanUnitConflict, useCartStore } from "@/features/pos/stores/useCartStore";
import {
  useProductSelectOptionsQuery,
  type ProductSelectOptions,
} from "@/features/products/public/selection-query.js";

const EMPTY_SELECT_OPTIONS: ProductSelectOptions = {
  brands: [],
  categories: [],
  suppliers: [],
  units: [],
};
import { findCatalogVariant, lookupRegisterBarcode, useCatalogPage } from "@/features/products/public/register-catalog.js";

const EMPTY_PRODUCT_LIST: ProductType[] = [];
import { ProductCard } from "../../../../components/common/ProductCard";
import { ShowVariants } from "../../../../components/common/ShowVariants";
import { SerialPickerDialog } from "./SerialPickerDialog";
import {
  ProductType,
  ProductVariantType,
} from "@/features/products/public/catalog-types";
import { toast } from "@/components/ui/toast";
import { addCatalogItem, registerOffline } from "../../addCatalogItem.js";
import { type LookupMatch, type LookupResponse, useBarcodeScanner } from "@/features/barcodes/public/scanner";
import {
  parseEmbeddedBarcode,
  validateCheckDigit,
  DEFAULT_EMBEDDED_CONFIG,
} from "@/features/barcodes/public/embedded-code";
import { BarcodeScanFeedback } from "@/features/barcodes/public/scan-feedback";
import {
  getScannedUnit,
} from "@/features/barcodes/public/catalog-lookup";

type ActiveSerialProduct = {
  scannedUnit?: import("../../types/cart.types").SellUnitRef;
  product: ProductType;
  variantId: number | undefined;
};

import { WindowsStockAge } from "./WindowsRecovery.js";
import { WindowsLabelDialog } from "./WindowsLabelDialog.js";

const EMPTY_SERIALS: string[] = [];

export function ProductList({
  scannerEnabled = true,
  pendingScanRef,
}: {
  scannerEnabled?: boolean;
  pendingScanRef?: Ref<() => boolean>;
}) {
  // P3-002: selector subscription — the whole-grid form re-renders on
  // every cart keystroke otherwise.
  const productSelectOptions =
    useProductSelectOptionsQuery().data ?? EMPTY_SELECT_OPTIONS;
  const [searchProducts, setSearchProducts] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [activeSerialProduct, setActiveSerialProduct] =
    useState<ActiveSerialProduct | null>(null);
  const [labelOpen, setLabelOpen] = useState(false);
  const scanning = scannerEnabled && !activeSerialProduct && !labelOpen;
  // A delayed lookup from before payment must never enter the next cart,
  // even if the payment dialog has closed by the time the request finishes.
  const scanSession = useRef({ active: false, generation: 0 });
  useLayoutEffect(() => {
    const session = scanSession.current;
    session.active = scanning;
    session.generation++;
    return () => { session.active = false; };
  }, [scanning]);
  const scanScope = useCallback(() =>
    scanSession.current.active && !dialogBlocksShortcut(null)
      ? `${scanSession.current.generation}:${productCatalogScope()}`
      : null, []);

  const catalog = useCatalogPage({ search: searchProducts, categoryId: selectedCategory, status: "active" }, true);
  const products = catalog.data ?? EMPTY_PRODUCT_LIST;
  const filteredProducts = products.filter(row => row.status !== "draft" && row.status !== "inactive");
  const activeCategories = productSelectOptions.categories.filter(
    (category) => category.status === "active",
  );

  const handleAdd = useCallback(async (product: ProductType) => {
    const result = await addCatalogItem(product);
    if (result !== true) {
      toast.add({ type: "error", title: product.name, description: result.error, priority: "high" });
    }
    return result;
  }, []);

  /**
   * Module scan handler — the scanner service only IDENTIFIES a barcode;
   * every sales business rule (catalog row, stock gate, serial tracking)
   * lives here. Throwing surfaces the failure as an error scan.
   */
  const handleResolved = useCallback(
    async (match: LookupMatch) => {
      const scope = scanScope();
      const canAdd = () => scope !== null && scope === scanScope();
      const findRow = (catalog: ProductType[]) =>
        catalog
          .flatMap((product) =>
            product.variants.map((variant) => ({ product, variant })),
          )
          .find(({ variant }) => variant.id === match.variantId);

      const matchProduct = await findCatalogVariant(match.variantId);
      if (!canAdd()) throw new Error("Register changed. Scan this item again.");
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
        if (registerOffline()) throw Error("Reconnect to select serial numbers.");
        setActiveSerialProduct({ product, variantId: variant.id,
          ...(window.ezposDesktop && scannedUnit && {scannedUnit:{
            ...scannedUnit,uomConversionId:scannedUnit.conversionId}}) });
        return;
      }
      const variantName = buildVariantName(product.name, variant.options);
      const enteredQuantity = weightQuantity && weightQuantity > 0 ? weightQuantity : 1;
      embeddedWeightRef.current = null;
      const result = await addCatalogItem(
        { ...product, name: variantName, variants: [variant] },
        {
          enteredQuantity,
          canAdd,
          unit: scannedUnit ? { ...scannedUnit, uomConversionId: scannedUnit.conversionId } : null,
        },
      );
      if (result !== true) throw Error(result.error);
      toast.add({ description: weightQuantity && weightQuantity > 0
        ? `${variantName} × ${weightQuantity} added.`
        : `${variantName} added to cart.` });
    },
    [scanScope],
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
    enabled: scanning,
    captureScope: scanScope,
    windowBlocked: dialogBlocksShortcut,
    wedge: { acceptTab: true },
    lookup: resolveScan,
    onResolve: handleResolved,
  });
  // F6 may follow the scan terminator before React commits a new render.
  // Read directly from the queue when opening payment.
  useImperativeHandle(pendingScanRef, () => () => scanner.scanner.getState().pending > 0, [scanner.scanner]);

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
  const handleSearchEnter = (text: string, burst: boolean) => {
    const query = text.trim().toLowerCase();
    if (!query || !scanScope()) return;
    const isExactCode = products.some((product) =>
      product.variants.some(
        (variant) =>
          variant.barcode?.trim().toLowerCase() === query ||
          variant.sku.trim().toLowerCase() === query,
      ),
    );
    const nameHits = products.some((product) =>
      product.name.toLowerCase().includes(query),
    );
    if (!burst && !isExactCode && nameHits && filteredProducts.length > 0) return;
    // Clear as soon as a code is submitted. Waiting for the network would
    // concatenate rapid scans or erase a new search when the first resolves.
    setSearchProducts("");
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
        <div className={`mb-2 flex items-center justify-between gap-3${window.ezposDesktop?.printLabel ? " flex-wrap" : ""}`}>
          <h2 className="text-sm font-medium text-muted-foreground">
            Products
          </h2>
          {window.ezposDesktop && !catalog.isPending &&
            <WindowsStockAge checkedAt={catalog.checkedAt} failed={catalog.isError} />}
          {window.ezposDesktop?.printLabel && (
            <button type="button" className="rounded border px-3 py-2 text-sm disabled:opacity-50"
              disabled={!scanning || scanner.state.pending > 0}
              onClick={() => { if (!scanner.scanner.getState().pending) setLabelOpen(true); }}>
              Print label
            </button>
          )}
          {labelOpen && (
            <WindowsLabelDialog
              products={filteredProducts}
              checkedAt={scannerEnabled && !catalog.isError && !catalog.isFetching ? catalog.checkedAt : undefined}
              close={() => setLabelOpen(false)}
            />
          )}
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

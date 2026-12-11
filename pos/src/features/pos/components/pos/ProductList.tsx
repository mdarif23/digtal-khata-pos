import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PackageSearch } from "lucide-react";
import { buildVariantName } from "@/lib/variantDisplay";
import { ProductHeader } from "./ProductHeader";
import api from "../../../../api/axios.js";
import { useCartStore } from "@/features/pos/stores/useCartStore";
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
  productKeys,
  productCatalogActions,
  readProductsCache,
  useProductsQuery,
} from "@/features/products/hooks/useProducts.js";
import { queryClient } from "@/lib/queryClient.js";

const EMPTY_PRODUCT_LIST: ProductType[] = [];
import { ProductCard } from "../../../../components/common/ProductCard";
import { ShowVariants } from "../../../../components/common/ShowVariants";
import { SerialPickerDialog } from "./SerialPickerDialog";
import {
  ProductType,
  ProductVariantType,
} from "@/features/products/product.schema";
import { toast } from "@/components/ui/toast";
import { checkAllowance } from "@/features/pos/offline/allocations.js";
import { readVariantBatches } from "@/features/pos/offline/catalog.js";
import type { LookupMatch } from "@/features/barcodes/barcode.api";
import {
  parseEmbeddedBarcode,
  validateCheckDigit,
  DEFAULT_EMBEDDED_CONFIG,
} from "@/features/barcodes/scanning/embeddedBarcode";
import { useBarcodeScanner } from "@/features/barcodes/scanning/useBarcodeScanner";
import { BarcodeScanFeedback } from "@/features/barcodes/scanning/BarcodeScanFeedback";
import {
  createCatalogLookup,
  getScannedUnit,
} from "@/features/barcodes/scanning/catalogLookup";
import {
  resolveDefaultSaleUnit,
} from "@/features/pos/hooks/useSellUnits";

type ActiveSerialProduct = {
  product: ProductType;
  variantId: number | undefined;
};

const EMPTY_SERIALS: string[] = [];

export function ProductList({
  scannerEnabled = true,
}: {
  scannerEnabled?: boolean;
}) {
  // P3-002: selector subscription — the whole-grid form re-renders on
  // every cart keystroke otherwise.
  const addToCart = useCartStore((s) => s.addToCart);
  const products = useProductsQuery().data ?? EMPTY_PRODUCT_LIST;
  const productSelectOptions =
    useProductSelectOptionsQuery().data ?? EMPTY_SELECT_OPTIONS;
  const [searchProducts, setSearchProducts] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [activeSerialProduct, setActiveSerialProduct] =
    useState<ActiveSerialProduct | null>(null);

  const filteredProducts = useMemo(() => {
    const query = searchProducts.trim().toLowerCase();

    return products.filter(
      (product) => {
        // B3-008: the POS catalog sells only ACTIVE products — the list
        // endpoint serves every status (the Products page needs them), so
        // draft/inactive rows used to appear here and sell. Legacy rows
        // with no status stay sellable.
        if (product.status === "draft" || product.status === "inactive") {
          return false;
        }
        const matchesQuery =
          !query ||
          product.name.toLowerCase().includes(query) ||
          product.variants.some(
            (variant) =>
              variant.sku.toLowerCase().includes(query) ||
              variant.barcode?.toLowerCase().includes(query),
          );
        const matchesCategory =
          selectedCategory === "all" ||
          product.categoryId === Number(selectedCategory);

        return matchesQuery && matchesCategory;
      },
    );
  }, [products, searchProducts, selectedCategory]);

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

      // The cart entry is built from the full local catalog row; refresh
      // it when the scanned variant is newer than the loaded catalog.
      let row = findRow(readProductsCache());
      if (!row) {
        // Scanned variant newer than the loaded catalog — refresh once.
        await queryClient.invalidateQueries({ queryKey: productKeys.catalog() });
        row = findRow(readProductsCache());
      }
      if (!row) {
        throw new Error(`${match.productName} is not in the loaded catalog.`);
      }

      const { product, variant } = row;
      // A match with a sell unit means ONE PACKAGE of that unit (1 Box);
      // its barcode is not the piece barcode.
      const scannedUnit = getScannedUnit(match);
      const baseUnitsPerScan = scannedUnit?.conversionFactor ?? 1;
      // Phase 4 (Feature 10-A): embedded WEIGHT — the parsed value is the
      // quantity in base units for weight-sold variants.
      const weightQuantity =
        scannedUnit == null && variant.soldByWeight === true
          ? (embeddedWeightRef.current ?? 0)
          : null;
      if (weightQuantity !== null && weightQuantity > 0) {
        addToCart(
          {
            ...product,
            name: buildVariantName(product.name, variant.options),
            variants: [variant],
          },
          undefined,
          weightQuantity,
        );
        embeddedWeightRef.current = null;
        setSearchProducts("");
        toast.add({
          description: `${buildVariantName(product.name, variant.options)} × ${weightQuantity} added.`,
        });
        return;
      }
      if (variant.quantity < baseUnitsPerScan) {
        throw new Error(`${product.name} is out of stock.`);
      }

      if (product.trackingType === "serial") {
        setSearchProducts("");
        setActiveSerialProduct({ product, variantId: variant.id });
        return;
      }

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
      // Offline allowance gate (Phase 3): allocated products can only take
      // what THIS terminal was granted; blocked products never sell offline.
      // The server re-checks and flags overages at sync time regardless.
      if (!navigator.onLine) {
        if (variant.id === undefined) return;
        const check = await checkAllowance(variant.id, baseUnitsPerScan);
        if (!check?.allowed) {
          toast.add({ type: "error", description: check.reason, priority: "high" });
          return;
        }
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

  // Local-first identification: loaded catalog matches never hit the
  // network; everything else resolves against the server (alias barcodes,
  // codes newer than the catalog).
  const lookup = useCallback(createCatalogLookup(readProductsCache), []);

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
          <span
            className="whitespace-nowrap text-xs text-muted-foreground"
            aria-live="polite"
          >
            {filteredProducts.length}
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
        {filteredProducts.length === 0 ? (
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
              );
            if (!added) {
              toast.add({
                type: "error",
                description: "Not enough stock available for this product.",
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

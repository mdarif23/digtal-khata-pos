import {MediaImage} from "@/features/products/MediaImage";
import { useState } from "react";
import { Plus } from "lucide-react";
import { AspectRatio } from "@/components/ui/aspect-ratio";
import { Card } from "@/components/ui/card";
import { SerialPickerDialog } from "@/features/pos/components/pos/SerialPickerDialog";
import { useCartStore } from "@/features/pos/stores/useCartStore";
import {
  ProductType,
  ProductVariantType,
} from "@/features/products/product.schema";
import { toast } from "../ui/toast";
import { useProductSelectOptionsQuery } from "@/features/products/public/selection-query.js";
import { getVariantPurchaseCost } from "@/features/products/utils/getVariantPurchaseCost";

export interface ProductCardProps {
  product: ProductType;
  handleAdd: ProductAddHandler;
  defaultVariant: ProductVariantType;
  type: "purchase" | "sale";
  onSerialClick?: (prod: ProductType) => void;
}

import { formatCurrency as currency } from "@/lib/format";

type ProductAddResult = void | boolean | { error: string };
export type ProductAddHandler = (
  product: ProductType,
) => ProductAddResult | Promise<ProductAddResult>;

export function ProductImage({
  src,
  alt,
  className,
}: {
  src: string | null;
  alt: string;
  className?: string;
}) {
  return <MediaImage src={src} alt={alt} className={`h-full w-full object-contain ${className??""}`}/>;
}

export function ProductCard({
  product,
  handleAdd,
  defaultVariant,
  type,
  onSerialClick,
}: ProductCardProps) {
  const categories = useProductSelectOptionsQuery().data?.categories ?? [];
  const [serialDialogOpen, setSerialDialogOpen] = useState(false);
  const [addError, setAddError] = useState("");
  const cartSerials = useCartStore(
    (state) =>
      state.cart.find((item) =>
        item.variants.some((variant) => variant.id === defaultVariant.id),
      )?.serialNumbers,
  );
  const addSerialItem = useCartStore((state) => state.addSerialItem);
  const inCart = useCartStore(state => type !== "sale" ? 0 : state.cart.reduce((sum, item) =>
    product.variants.some(v => v.id === item.variants[0]?.id)
      ? sum + item.quantity * (item.conversionFactor ?? 1)
      : sum, 0));

  const totalQuantity = product.variants.reduce(
    (total, variant) => total + variant.quantity,
    0,
  );
  const totalAlertQuantity = product.variants.reduce(
    (total, variant) => total + variant.alertQuantity,
    0,
  );
  const outOfStock = totalQuantity <= 0;
  const lowStock =
    totalQuantity > 0 && totalQuantity + inCart <= totalAlertQuantity;
  const isSale = type === "sale";
  const isUnavailable = isSale && outOfStock;
  const categoryName = categories.find(
    (category) => category.value === product.categoryId,
  )?.label;
  const prices = product.variants.map((variant) =>
    isSale ? variant.sellingPrice : getVariantPurchaseCost(variant),
  );
  const minPrice = prices.length ? Math.min(...prices) : 0;
  const maxPrice = prices.length ? Math.max(...prices) : 0;
  const priceLabel =
    prices.length > 1 && minPrice !== maxPrice
      ? `${currency(minPrice)} – ${currency(maxPrice)}`
      : currency(
          isSale
            ? defaultVariant.sellingPrice
            : getVariantPurchaseCost(defaultVariant),
        );
  const isSerial = isSale && product.trackingType === "serial";
  const canInteract = !product.hasVariants && !isUnavailable;

  const handleActivate = async () => {
    if (!canInteract) return;
    if (isSerial) {
      if (onSerialClick) {
        onSerialClick(product);
      } else {
        setSerialDialogOpen(true);
      }
      return;
    }

    setAddError("");
    const added = await handleAdd({ ...product, variants: [defaultVariant] });
    if (added && typeof added === "object") {
      setAddError(added.error);
      return;
    }
    if (isSale && added !== false) {
      toast.add({ description: `${product.name} added to cart.` });
    }
  };

  return (
    <>
      <Card
        role={canInteract ? "button" : undefined}
        tabIndex={canInteract ? 0 : undefined}
        aria-disabled={isUnavailable || undefined}
        onClick={handleActivate}
        onKeyDown={(event) => {
          if (canInteract && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            handleActivate();
          }
        }}
        className={`group relative h-full cursor-pointer select-none gap-0 rounded-xl p-2.5 text-left shadow-none ring-1 ring-border/70 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md hover:ring-primary/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:p-3 ${
          isUnavailable
            ? "cursor-not-allowed opacity-75"
            : "active:scale-[0.99]"
        }`}
      >
        <div className="relative overflow-hidden rounded-lg bg-muted/30">
          <AspectRatio ratio={1}>
            <ProductImage
              src={defaultVariant.imageUrl??product.imageUrl}
              alt={product.name}
              className="transition-transform duration-300 group-hover:scale-105"
            />
          </AspectRatio>
          {product.hasVariants && (
            <span className="absolute left-2 top-2 rounded-full border bg-background/90 px-2 py-0.5 text-[10px] font-medium text-foreground shadow-sm backdrop-blur">
              {product.variants.length} options
            </span>
          )}
          {isUnavailable ? (
            <span className={`absolute inset-x-0 bottom-0 px-2 py-1.5 text-center text-xs font-semibold ${inCart > 0 ? "bg-primary text-primary-foreground" : "bg-destructive/90 text-white"}`}>
              {inCart > 0 ? "All in cart" : "Out of stock"}
            </span>
          ) : lowStock ? (
            <span className="absolute bottom-2 left-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200">
              Low stock
            </span>
          ) : null}
          {canInteract && (
            <span className="absolute bottom-2 right-2 flex size-8 items-center justify-center rounded-full bg-primary text-primary-foreground opacity-0 shadow transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
              <Plus className="size-4" aria-hidden="true" />
            </span>
          )}
        </div>

        <div className="min-w-0 flex-1 pt-3">
          <h2 className="truncate text-sm font-medium leading-5 sm:text-[15px]">
            {product.name}
          </h2>
          <p className="mt-0.5 min-h-4 truncate text-xs text-muted-foreground">
            {categoryName ?? (product.hasVariants ? "Choose an option" : " ")}
          </p>
        </div>

        <div className="mt-2 flex flex-wrap items-end justify-between gap-x-2">
          <span className="min-w-0 truncate text-sm font-semibold tracking-tight sm:text-base">
            {priceLabel}
          </span>
          <span
            className={`shrink-0 text-[11px] ${
              lowStock ? "font-medium text-amber-700 dark:text-amber-300" : "text-muted-foreground"
            }`}
          >
            {inCart > 0
              ? `${Number(inCart.toFixed(3))} in cart · ${Number(totalQuantity.toFixed(3))} available`
              : `${Number(totalQuantity.toFixed(3))} in stock`}
          </span>
        </div>
        {addError && <p role="alert" className="mt-1 text-xs text-destructive">{addError}</p>}
      </Card>

      {isSerial && !onSerialClick && (
        <SerialPickerDialog
          serialDialogOpen={serialDialogOpen}
          setSerialDialogOpen={setSerialDialogOpen}
          variantId={defaultVariant.id}
          selected={cartSerials ?? []}
          onConfirm={(serials) => {
            if (!addSerialItem(product, defaultVariant.id, serials)) {
              toast.add({
                type: "error",
                description: "Not enough stock available for this product.",
                priority: "high",
              });
              return false;
            }
            toast.add({ description: `${product.name} added to cart.` });
            return true;
          }}
        />
      )}
    </>
  );
}

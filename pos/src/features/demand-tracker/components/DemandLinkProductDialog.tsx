import { useEffect, useMemo, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { useProductsQuery } from "@/features/products/hooks/useProducts.js";
import { useLinkDemandProduct } from "../hooks/useDemand.js";
import type { DemandListRow } from "../types/demand.types.js";

/**
 * Link an existing catalog product to a demand (Phase 3). Search runs on
 * the client-cached catalog; the demand keeps ONE product + variant — the
 * default variant auto-picked when the product has several, re-pickable
 * here. The backend re-verifies business + product-variant linkage.
 */
export function DemandLinkProductDialog({
  demand,
  open,
  onOpenChange,
}: {
  demand: DemandListRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [search, setSearch] = useState("");
  const [productId, setProductId] = useState<number | null>(null);
  const [variantId, setVariantId] = useState<number | null>(null);
  const link = useLinkDemandProduct();

  const products = useProductsQuery().data ?? [];

  useEffect(() => {
    if (open) {
      setSearch("");
      setProductId(null);
      setVariantId(null);
    }
  }, [open]);

  const matches = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (query.length < 2) return [];
    return products
      .filter(
        (product) =>
          product.name.toLowerCase().includes(query) ||
          product.variants.some((variant) =>
            variant.sku.toLowerCase().includes(query),
          ),
      )
      .slice(0, 8);
  }, [search, products]);

  const selectedProduct = matches.find((p) => p.id === productId) ?? null;
  const variantOptions = selectedProduct?.variants ?? [];

  useEffect(() => {
    if (selectedProduct) {
      const defaultVariant =
        selectedProduct.variants.find((variant) => variant.isDefault) ??
        selectedProduct.variants[0];
      setVariantId(defaultVariant?.id ?? null);
    } else {
      setVariantId(null);
    }
  }, [selectedProduct]);

  const submit = async () => {
    if (!demand || productId === null) return;
    try {
      await link.mutateAsync({
        id: demand.id,
        productId,
        ...(variantId !== null && { variantId }),
      });
      toast.add({
        type: "success",
        title: "Product linked",
        description: `"${demand.name}" is now tracked against the catalog product.`,
      });
      onOpenChange(false);
    } catch (error) {
      toast.add({
        type: "error",
        title: "Could not link the product",
        description: getErrorMessage(error),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-hotkey-ignore className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Link existing product</DialogTitle>
          <DialogDescription>
            Point the demand “{demand?.name}” at a product you already sell —
            live stock and purchase hints start flowing immediately.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="link-search">Search catalog</Label>
            <Input
              id="link-search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Product name or SKU…"
              autoComplete="off"
            />
          </div>
          <div className="max-h-40 overflow-y-auto rounded-lg border">
            {search.trim().length < 2 ? (
              <p className="px-3 py-3 text-xs text-muted-foreground">
                Type at least 2 characters.
              </p>
            ) : matches.length === 0 ? (
              <p className="px-3 py-3 text-xs text-muted-foreground">
                No catalog match — use “Add to catalog” instead.
              </p>
            ) : (
              matches.map((product) => (
                <button
                  key={product.id}
                  type="button"
                  className={`flex w-full items-center justify-between gap-2 border-b px-3 py-2 text-left text-sm last:border-b-0 ${
                    productId === product.id ? "bg-muted" : "hover:bg-muted/50"
                  }`}
                  onClick={() => setProductId(product.id)}
                >
                  <span className="truncate">{product.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {product.variants.length} variant
                    {product.variants.length === 1 ? "" : "s"}
                  </span>
                </button>
              ))
            )}
          </div>

          {selectedProduct && variantOptions.length > 1 ? (
            <div className="space-y-1.5">
              <Label>Variant</Label>
              <Select
                value={variantId !== null ? String(variantId) : undefined}
                onValueChange={(value) => setVariantId(Number(value))}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Pick a variant" />
                </SelectTrigger>
                <SelectContent>
                  {variantOptions.map((variant) => (
                    <SelectItem key={variant.id} value={String(variant.id)}>
                      {variant.sku}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={submit}
            disabled={productId === null || link.isPending}
          >
            {link.isPending ? "Linking…" : "Link product"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

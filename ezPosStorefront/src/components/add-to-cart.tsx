"use client";
import { useExperience } from "./experience";
import { preferredVariant } from "@/lib/purchase-options";
import { Gallery } from "./gallery";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useCart } from "./cart-context";
import { formatPrice } from "@/lib/format";
import type { StorefrontProduct } from "@/lib/backend";

/**
 * Variant selection + add-to-cart. Availability comes from the server
 * (reservation engine); checkout revalidates stock server-side.
 */
export function AddToCart({ product, variant }: { product: StorefrontProduct; variant?: number }) {
  const initial =
    product.variants.find((v) => v.id === variant && v.availability > 0)?.id ??
    preferredVariant(product)?.id;
  const [id, setId] = useState(initial);
  return (
    <>
      <Gallery
        product={product}
        key={product.variants.find((v) => v.id === id)?.imageIds?.join() || product.id}
        variant={id}
      />
      <div>
        {product.brandName && (
          <p className="text-xs uppercase tracking-wide opacity-60">{product.brandName}</p>
        )}
        <h1 className="mt-1 text-2xl font-bold">{product.name}</h1>
        {id && (
          <p className="mt-3 text-2xl font-bold text-[var(--sf-primary)]">
            {formatPrice(product.variants.find((v) => v.id === id)!.price)}
          </p>
        )}
        <Controls initial={initial} key={initial} product={product} onChange={setId} />
        {product.description && (
          <p className="mt-6 whitespace-pre-line border-t pt-6">{product.description}</p>
        )}
      </div>
    </>
  );
}
function Controls({
  product,
  onChange,
  initial,
}: {
  product: StorefrontProduct;
  initial?: number;
  onChange: (id: number) => void;
}) {
  const { bn } = useExperience();
  const { addItem } = useCart();
  const inStockVariants = useMemo(
    () => product.variants.filter((variant) => variant.availability > 0),
    [product.variants],
  );
  const [variantId, setVariantId] = useState<number | null>(initial ?? null);
  const [quantity, setQuantity] = useState(1);
  const [added, setAdded] = useState(false);

  const selected = product.variants.find((variant) => variant.id === variantId) ?? product.variants[0];
  const soldOut = !selected || selected.availability <= 0;

  if (product.variants.length === 0) {
    return (
      <p className="mt-6 rounded-lg bg-slate-100 p-4 text-sm opacity-70">
        {bn ? "পণ্যটি এখন পাওয়া যাচ্ছে না।" : "This product is currently unavailable."}
      </p>
    );
  }

  return (
    <div className="mt-6 space-y-4">
      {product.variants.length > 1 ? (
        <div>
          <label htmlFor="variant" className="mb-1 block text-sm font-medium">
            Option
          </label>
          <select
            id="variant"
            className="sf-input max-w-xs"
            value={variantId ?? ""}
            onChange={(event) => {
              onChange(Number(event.target.value));
              setVariantId(Number(event.target.value));
              setQuantity(1);
              setAdded(false);
            }}
          >
            {product.variants.map((variant) => (
              <option key={variant.id} value={variant.id} disabled={variant.availability <= 0}>
                {[variant.name || variant.options || variant.sku, formatPrice(variant.price)]
                  .filter(Boolean)
                  .join(" — ")}
                {variant.availability <= 0
                  ? " (" + (variant.unavailableReason ?? "Unavailable") + ")"
                  : ""}
              </option>
            ))}
          </select>
          {inStockVariants.length === 0 ? (
            <p className="mt-2 text-sm font-semibold text-red-600">
              {selected?.unavailableReason ?? "Unavailable"}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center">
          <button
            type="button"
            aria-label="Decrease quantity"
            className="sf-btn-outline rounded-r-none"
            onClick={() => setQuantity((q) => Math.max(1, q - 1))}
            disabled={soldOut}
          >
            −
          </button>
          <input
            aria-label="Quantity"
            className="sf-input w-14 rounded-none text-center"
            value={quantity}
            readOnly
          />
          <button
            type="button"
            aria-label="Increase quantity"
            className="sf-btn-outline rounded-l-none"
            onClick={() => setQuantity((q) => Math.min(99, selected?.availability ?? 0, q + 1))}
            disabled={soldOut}
          >
            +
          </button>
        </div>
        <button
          type="button"
          className="sf-btn"
          disabled={soldOut || quantity > (selected?.availability ?? 0)}
          onClick={() => {
            if (!selected) return;
            addItem({
              serial: !!product.serial,
              variantId: selected.id,
              productId: product.id,
              name: product.name,
              variantLabel: product.variants.length > 1 ? selected.options || selected.sku : "",
              price: selected.price,
              image: selected.gallery?.[0]?.small ?? product.images[0] ?? null,
              quantity,
            });
            setAdded(true);
          }}
        >
          {soldOut
            ? (selected?.unavailableReason ?? "Unavailable")
            : bn
              ? "কার্টে যোগ করুন"
              : "Add to cart"}
        </button>
        {added ? (
          <Link href="/cart" className="text-sm font-semibold text-[var(--sf-primary)] hover:underline">
            {bn ? "যোগ হয়েছে — কার্ট দেখুন →" : "Added — view cart →"}
          </Link>
        ) : null}
      </div>
      {selected && selected.availability > 0 && selected.availability <= 5 ? (
        <p className="text-xs font-medium text-amber-700">Only {selected.availability} left in stock</p>
      ) : null}
    </div>
  );
}

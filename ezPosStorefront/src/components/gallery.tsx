"use client";
import { useRef, useState } from "react";
import type { StorefrontProduct } from "@/lib/backend";

export function Gallery({
  product,
  variant,
}: {
  product: StorefrontProduct;
  variant?: number;
}) {
  const selected = product.variants.find((v) => v.id === variant);
  const items = selected?.gallery?.length
    ? selected.gallery
    : product.gallery?.length
      ? product.gallery
      : product.images.map((url) => ({
          id: url,
          url,
          small: url,
          large: url,
          thumbnailUrl: url,
          alt: "",
          caption: "",
        }));
  const [active, setActive] = useState("");
  const [broken, setBroken] = useState<string[]>([]);
  const [zoom, setZoom] = useState(false);
  const start = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const index = Math.max(
    0,
    items.findIndex((i) => i.id === active),
  );
  const item = items[index];
  if (!item)
    return (
      <div className="sf-card grid aspect-square place-items-center bg-slate-100 text-slate-500">
        No image available
      </div>
    );
  function move(delta: number) {
    setActive(items[(index + delta + items.length) % items.length].id);
    setZoom(false);
  }
  const controls = items.length > 1 && (
    <div className="flex items-center justify-between gap-3 py-2">
      <button
        className="sf-btn-outline"
        aria-label="Previous image"
        onClick={() => move(-1)}
      >
        ←
      </button>
      <span aria-live="polite">
        {index + 1} / {items.length}
      </span>
      <button
        className="sf-btn-outline"
        aria-label="Next image"
        onClick={() => move(1)}
      >
        →
      </button>
    </div>
  );
  return (
    <section
      aria-label="Product photos"
      className="min-w-0"
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") move(-1);
        if (e.key === "ArrowRight") move(1);
      }}
      onTouchStart={(e) => (start.current = e.touches[0].clientX)}
      onTouchEnd={(e) => {
        const d = e.changedTouches[0].clientX - start.current;
        if (Math.abs(d) > 55) move(d > 0 ? -1 : 1);
      }}
    >
      <button
        className="sf-card relative grid aspect-square w-full place-items-center overflow-hidden bg-slate-50"
        aria-label="View fullscreen"
        onClick={() => {
          setZoom(false);
          dialog.current?.showModal();
        }}
      >
        {broken.includes(item.id) ? (
          "Image unavailable"
        ) : (
          <img
            src={item.url}
            srcSet={
              item.small +
              " 400w, " +
              item.url +
              " 800w, " +
              item.large +
              " 1600w"
            }
            sizes="(min-width:1024px) 48vw, 95vw"
            alt={item.alt || product.name}
            className="absolute inset-0 h-full w-full object-contain"
            onError={() => setBroken([...broken, item.id])}
          />
        )}
        <span className="absolute bottom-3 right-3 rounded-full bg-white/90 px-3 py-1 text-xs text-black">
          Expand ↗
        </span>
      </button>
      {item.caption && <p className="mt-2 text-sm">{item.caption}</p>}
      {controls}
      {items.length > 1 && (
        <div className="flex gap-2 overflow-auto p-1">
          {items.map((i, n) => (
            <button
              aria-label={"Show image " + (n + 1)}
              aria-pressed={index === n}
              key={i.id}
              className="size-16 shrink-0 rounded-lg border p-1 aria-pressed:ring-2"
              onClick={() => setActive(i.id)}
            >
              <img
                loading="lazy"
                className="h-full w-full object-contain"
                src={i.thumbnailUrl}
                alt=""
              />
            </button>
          ))}
        </div>
      )}
      <dialog
        ref={dialog}
        className="m-auto w-[96vw] rounded-xl p-3 backdrop:bg-black/80"
      >
        <div className="flex justify-between">
          <button className="sf-btn-outline" onClick={() => setZoom(!zoom)}>
            {zoom ? "Fit image" : "Zoom in"}
          </button>
          <button className="sf-btn" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
        <div className="h-[72vh] overflow-auto">
          <img
            src={item.large}
            loading="lazy"
            alt={item.alt || product.name}
            className={
              zoom ? "w-[200%] max-w-none" : "size-full object-contain"
            }
          />
        </div>
        {controls}
      </dialog>
    </section>
  );
}

import { findCatalogVariant } from "@/features/products/public/register-catalog.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { productCatalogActions, useProductsQuery } from "@/features/products/public/catalog.js";
import type { ProductType } from "@/features/products/public/catalog-types.js";

const EMPTY_PRODUCT_LIST: ProductType[] = [];
import { useCartStore } from "@/features/pos/stores/useCartStore";
import { resolveDefaultSaleUnit } from "@/features/pos/hooks/useSellUnits";
import {
  getSpeedKeysApi,
  saveSpeedKeysApi,
  TILE_COLOR_CLASS,
  TILE_COLORS,
  type SpeedKeyTile,
} from "./speedKeys.api";

function extractError(error: unknown, fallback: string): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "response" in error &&
    typeof (error as { response?: { data?: { message?: string } } }).response
      ?.data?.message === "string"
  ) {
    return (error as { response: { data: { message: string } } }).response.data
      .message;
  }
  return fallback;
}

/**
 * Speed keys / visual product grid (Phase 3 — master prompt Feature 2).
 * Tiles reference real variants from the product store — clicking adds the
 * same default sale unit the product grid does. Per-user layout, edited
 * inline (label, color, order, remove).
 */
export function SpeedKeyGrid() {
  const { i18n } = useTranslation();
  const t = (en:string,bn:string) => i18n.language?.startsWith("bn") ? bn : en;
  const editable = !window.ezposDesktop || !!window.ezposDesktop.advanced;
  const [tiles, setTiles] = useState<SpeedKeyTile[] | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<SpeedKeyTile[]>([]);
  const [saving, setSaving] = useState(false);
  const picker = useProductsQuery(editorOpen);
  const products = editorOpen && picker.data ? picker.data : EMPTY_PRODUCT_LIST;
  // Variant picker options built from the loaded catalog (variantId →
  // "Product · SKU") — no dependency on the add-product option groups.
  const variantPickerOptions = useMemo(
    () =>
      products.flatMap((product) =>
        product.variants
          .filter((v) => v.id !== undefined)
          .map((v) => ({
            value: String(v.id),
            label: `${product.name}${v.sku ? ` · ${v.sku}` : ""}`,
          })),
      ),
    [products],
  );
  const addToCart = useCartStore((state) => state.addToCart);

  const load = useCallback(async () => {
    try {
      setTiles(await getSpeedKeysApi());
    } catch {
      setTiles(window.ezposDesktop ? null : []);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleTileClick = useCallback(
    async (tile: SpeedKeyTile) => {
      const product = await findCatalogVariant(tile.variantId).catch(() => undefined);
      if (!product) {
        toast.add({
          title: "Product not in the loaded catalog — search for it instead.",
          type: "error",
        });
        return;
      }
      const variant = product.variants.find((v) => v.id === tile.variantId);
      if (!variant?.id || product.trackingType === "serial" || ((!navigator.onLine || window.ezposDesktop) && product.trackingType === "batch")) {
        toast.add({ title: "Select this item in the product grid to choose its tracking details.", type: "error" });
        return;
      }
      const unit = await resolveDefaultSaleUnit(variant.id).catch(() => undefined);
      if (!productCatalogActions.tryTakeVariantStock(variant.id, unit?.conversionFactor ?? 1)) {
        toast.add({ title: "Insufficient stock for this speed key.", type: "error" });
        return;
      }
      addToCart({ ...product, variants: [variant] }, unit ?? undefined);
    },
    [addToCart],
  );

  const sortedTiles = useMemo(
    () => (tiles ?? []).slice().sort((a, b) => a.sortOrder - b.sortOrder),
    [tiles],
  );

  function openEditor() {
    setDraft([...(tiles ?? [])].sort((a, b) => a.sortOrder - b.sortOrder));
    setEditorOpen(true);
  }

  async function saveEditor() {
    setSaving(true);
    try {
      const normalized = draft.map((tile, idx) => ({ ...tile, sortOrder: idx }));
      setTiles(await saveSpeedKeysApi(normalized));
      setEditorOpen(false);
      toast.add({ title: "Speed keys saved.", type: "success" });
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to save the layout."), type: "error" });
    } finally {
      setSaving(false);
    }
  }

  const selectedIds = new Set(draft.map((t) => t.variantId));

  return (
    <div className="grid gap-1.5 px-4 pt-3 sm:px-5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">{t("Speed keys","দ্রুত পণ্য")}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-1.5 text-xs"
          disabled={!editable || tiles===null}
          aria-label={t("Edit speed keys","দ্রুত পণ্য সাজান")}
          onClick={openEditor}
        >
          <Pencil className="size-3" /> {t("Edit","সাজান")}
        </Button>
      </div>
      {sortedTiles.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {tiles===null ? t("Speed keys unavailable.","দ্রুত পণ্য পাওয়া যাচ্ছে না।") :
            editable ? t("Add frequently sold products.","বেশি বিক্রি হয় এমন পণ্য যোগ করুন।") :
            t("Edit your keys in web POS.","ওয়েব পিওএসে তালিকা সাজান।")}
        </p>
      ) : (
        <div className="grid max-h-[20dvh] grid-cols-3 gap-1.5 overflow-y-auto p-1 sm:grid-cols-6 lg:grid-cols-8">
          {sortedTiles.map((tile) => (
            <button
              key={`${tile.variantId}-${tile.sortOrder}`}
              type="button"
              onClick={() => void handleTileClick(tile)}
              className={`truncate rounded-md border px-1.5 py-2 text-xs font-medium transition-colors ${TILE_COLOR_CLASS[tile.color] ?? TILE_COLOR_CLASS.slate}`}
              title={tile.label}
            >
              {tile.label}
            </button>
          ))}
        </div>
      )}

      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("Edit speed keys","দ্রুত পণ্য সাজান")}</DialogTitle>
            <DialogDescription>
              {t("Only your personal speed keys will change.","শুধু আপনার দ্রুত পণ্যের তালিকা বদলাবে।")}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            {draft.map((tile, idx) => (
              <div key={`${tile.variantId}-${idx}`} className="flex items-center gap-1.5">
                <Input
                  className="h-8 flex-1"
                  aria-label={t("Label ","নাম ")+(idx+1)}
                  maxLength={40}
                  value={tile.label}
                  onChange={(e) =>
                    setDraft(
                      draft.map((t, i) =>
                        i === idx ? { ...t, label: e.target.value } : t,
                      ),
                    )
                  }
                />
                <select
                  className="h-8 rounded-md border bg-background text-xs"
                  aria-label={t("Color ","রং ")+(idx+1)}
                  value={tile.color}
                  onChange={(e) =>
                    setDraft(
                      draft.map((t, i) =>
                        i === idx ? { ...t, color: e.target.value } : t,
                      ),
                    )
                  }
                >
                  {TILE_COLORS.map((color) => (
                    <option key={color} value={color}>
                      {color}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("Move up · ","উপরে নিন · ")+tile.label}
                  disabled={idx === 0}
                  onClick={() => {
                    const next = [...draft];
                    [next[idx - 1], next[idx]] = [next[idx]!, next[idx - 1]!];
                    setDraft(next);
                  }}
                >
                  ↑
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("Move down · ","নিচে নিন · ")+tile.label}
                  disabled={idx === draft.length - 1}
                  onClick={() => {
                    const next = [...draft];
                    [next[idx + 1], next[idx]] = [next[idx]!, next[idx + 1]!];
                    setDraft(next);
                  }}
                >
                  ↓
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("Remove · ","সরান · ")+tile.label}
                  onClick={() => setDraft(draft.filter((_, i) => i !== idx))}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}

            <div className="mt-1 grid gap-1.5 rounded-md border border-dashed p-2">
              <Label className="text-xs">{t("Add a variant","পণ্য যোগ করুন")}</Label>
              <Select
                onValueChange={(value) => {
                  const variantId = Number(value);
                  if (draft.length>=60 || variantId<=0 || !Number.isInteger(variantId) || selectedIds.has(variantId)) return;
                  const product = products.find((p) =>
                    p.variants.some((v) => v.id === variantId),
                  );
                  setDraft([
                    ...draft,
                    {
                      variantId,
                      label: product?.name.slice(0,40).replace(/[\uD800-\uDBFF]$/,"") ?? `Variant ${variantId}`,
                      color: TILE_COLORS[draft.length % TILE_COLORS.length]!,
                      sortOrder: draft.length,
                    },
                  ]);
                }}
                items={variantPickerOptions}
              >
                <SelectTrigger className="w-full" aria-label={t("Add a variant","পণ্য যোগ করুন")}>
                  <SelectValue placeholder={t("Pick a product / variant","পণ্য বাছুন")} />
                </SelectTrigger>
                <SelectContent>
                  {variantPickerOptions.map((option) => (
                    <SelectItem
                      key={option.value}
                      value={option.value}
                      disabled={selectedIds.has(Number(option.value))}
                    >
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {draft.length === 0 ? (
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Plus className="size-3" /> {t("Pick products above to add tiles.","উপর থেকে পণ্য বাছুন।")}
                </p>
              ) : null}
            </div>
          </div>
          <DialogFooter>
            <Button onClick={() => void saveEditor()} disabled={saving}>
              {saving ? t("Saving…","সংরক্ষণ হচ্ছে…") : t("Save layout","তালিকা সংরক্ষণ")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

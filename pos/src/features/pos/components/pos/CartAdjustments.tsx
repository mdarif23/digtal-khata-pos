import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { toast } from "@/components/ui/toast.js";
import { formatCurrency } from "@/lib/format.js";
import type { CartSchemaType } from "../../schemas/cart.schema.js";

type AdjustmentForm = Pick<UseFormReturn<CartSchemaType>, "control" | "setValue">;

interface CartAdjustmentsProps {
  form: AdjustmentForm;
  showCoupon: boolean;
  hasItems: boolean;
}

export function CartAdjustments({ form, showCoupon, hasItems }: CartAdjustmentsProps) {
  return (
    <>
      <div className="col-span-12">
        {showCoupon && <CouponInput form={form} />}
      </div>
      <div className="col-span-12">
        <ChargesEditor form={form} hasItems={hasItems} />
      </div>
    </>
  );
}

// ---------- coupon entry (Module 6) ----------
function CouponInput({ form }: { form: AdjustmentForm }) {
  const { t } = useTranslation();
  const value = useWatch({ control: form.control, name: "couponCode" });
  return (
    <Input
      placeholder={t("pos:couponPlaceholder", {
        defaultValue: "Coupon code (optional)",
      })}
      maxLength={60}
      value={value ?? ""}
      onChange={(e) =>
        form.setValue("couponCode", e.target.value.toUpperCase() || undefined)
      }
      className="uppercase"
    />
  );
}

// ---------- named sale charges (P3 Phase 1 F1) ----------
// Post-VAT additive extras (delivery, service, packing) that the backend
// prices identically on quote and checkout and stores on sale_charges.
function ChargesEditor({ form, hasItems }: Pick<CartAdjustmentsProps, "form" | "hasItems">) {
  const { t } = useTranslation();
  const charges = useWatch({ control: form.control, name: "charges" }) ?? [];
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const chargesTotal = charges.reduce(
    (sum, c) => sum + (Number(c.amount) || 0),
    0,
  );

  const add = () => {
    const trimmed = label.trim();
    const value = Number(amount);
    if (!trimmed) {
      toast.add({
        type: "error",
        description: t("pos:enterChargeLabel", {
          defaultValue: "Enter a charge label.",
        }),
      });
      return;
    }
    if (!Number.isFinite(value) || value < 0) {
      toast.add({
        type: "error",
        description: t("pos:enterValidAmount", {
          defaultValue: "Enter a valid amount.",
        }),
      });
      return;
    }
    if (charges.length >= 20) {
      toast.add({
        type: "error",
        description: t("pos:maxCharges", {
          defaultValue: "Up to 20 charges per sale.",
        }),
      });
      return;
    }
    form.setValue("charges", [
      ...charges,
      { label: trimmed.slice(0, 120), amount: Math.round(value * 100) / 100 },
    ]);
    setLabel("");
    setAmount("");
  };

  const remove = (index: number) => {
    form.setValue(
      "charges",
      charges.filter((_, i) => i !== index),
    );
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="outline"
            className="h-10 w-full"
            disabled={!hasItems}
          >
            {charges.length > 0
              ? t("pos:chargesWithCount", {
                  defaultValue: "Charges ({{count}}) · {{total}}",
                  count: charges.length,
                  total: formatCurrency(chargesTotal),
                })
              : t("pos:addCharges", { defaultValue: "Add charges" })}
          </Button>
        }
      />
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("pos:saleCharges", { defaultValue: "Sale charges" })}
          </DialogTitle>
          <DialogDescription>
            {t("pos:chargesDescription", {
              defaultValue:
                "Named extras added to the final total after VAT (e.g. delivery, service). They are never discounted.",
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          {charges.length > 0 ? (
            charges.map((c, i) => (
              <div
                key={`${c.label}-${i}`}
                className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"
              >
                <span className="truncate font-medium">{c.label}</span>
                <span className="flex items-center gap-3 tabular-nums">
                  {formatCurrency(Number(c.amount) || 0)}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t("pos:removeCharge", {
                      defaultValue: "Remove {{label}}",
                      label: c.label,
                    })}
                    onClick={() => remove(i)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </span>
              </div>
            ))
          ) : (
            <p className="py-2 text-center text-sm text-muted-foreground">
              {t("pos:noChargesAdded", { defaultValue: "No charges added." })}
            </p>
          )}
        </div>
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor="charge-label">
              {t("common:label", { defaultValue: "Label" })}
            </Label>
            <Input
              id="charge-label"
              placeholder={t("pos:chargePlaceholderDelivery", {
                defaultValue: "Delivery",
              })}
              maxLength={120}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div className="w-28 space-y-1">
            <Label htmlFor="charge-amount">
              {t("common:amount", { defaultValue: "Amount" })}
            </Label>
            <Input
              id="charge-amount"
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <Button type="button" onClick={add} aria-label={t("common:add", { defaultValue: "Add" })}>
            <Plus className="size-4" />
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" onClick={() => setOpen(false)}>
            {t("common:done", { defaultValue: "Done" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

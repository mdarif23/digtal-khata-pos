import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatCurrency } from "@/lib/format";
import { previewPricingApi } from "../pricing.api";
import type { ProfitabilityAssumptions } from "../pricing.types";

const fields = [
  { name: "fixedSellingCost", label: "Fixed selling cost (৳)", step: 0.01, max: 100_000_000 },
  { name: "sellingFeePercent", label: "Selling fee (%)", step: 0.001, max: 99.999 },
  { name: "targetContributionMarginPercent", label: "Target contribution margin (%)", step: 0.001, max: 99.999 },
] as const;

export function ProfitabilityPreviewDialog({
  variantId,
  label,
  onClose,
}: {
  variantId: number;
  label: string;
  onClose: () => void;
}) {
  const preview = useMutation({
    mutationFn: async (profitability: ProfitabilityAssumptions) => {
      const [row] = await previewPricingApi([variantId], { profitability });
      return row;
    },
  });
  const row = preview.data;
  const result = row?.profitability;
  const breakdown = row && result && [
    ["Weighted landed cost", row.cost],
    [row.recommendedPrice == null ? "Current price used" : "Rounded recommendation used", result.evaluatedPrice],
    ["Gross profit", result.grossProfit, result.grossMarginPercent],
    ["Percentage selling fee", result.percentageSellingFee],
    ["Contribution profit", result.contributionProfit, result.contributionMarginPercent],
    ["Inventory break-even price", result.inventoryBreakEvenPrice],
    ["Contribution break-even price", result.contributionBreakEvenPrice],
    ["Configured minimum price", result.minimumPermittedPrice],
    ["Price for target contribution margin", result.targetContributionPrice],
  ] as const;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Profit preview</DialogTitle>
          <DialogDescription>
            {label}. Amounts are per base unit and exclude VAT. The percentage fee is based on the preview price.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onChange={() => preview.reset()}
          onSubmit={(event) => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            preview.mutate({
              fixedSellingCost: Number(values.get("fixedSellingCost")),
              sellingFeePercent: Number(values.get("sellingFeePercent")),
              targetContributionMarginPercent: Number(values.get("targetContributionMarginPercent")),
            });
          }}
        >
          <fieldset className="space-y-3" disabled={preview.isPending}>
            {fields.map(({ name, label: fieldLabel, step, max }) => (
              <div className="space-y-1" key={name}>
                <Label htmlFor={name}>{fieldLabel}</Label>
                <Input id={name} name={name} type="number" min={0} max={max} step={step} defaultValue={0} required />
              </div>
            ))}
            <Button type="submit">{preview.isPending ? "Calculating…" : "Calculate profit preview"}</Button>
          </fieldset>
        </form>
        {preview.isError && (
          <p role="alert" className="text-sm text-destructive">
            Preview failed. Check that selling fee and target margin total less than 100%, then try again.
          </p>
        )}
        {row && !result && (
          <p role="status" className="text-sm">
            {row.unavailableReason ?? "Profit figures are unavailable for this variant."}
          </p>
        )}
        {result?.minimumPermittedPriceUnavailable && (
          <p role="status" className="text-sm">
            A 100% gross margin floor cannot be reached with a positive inventory cost.
          </p>
        )}
        {breakdown && (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm" aria-live="polite">
            {breakdown.map(([name, amount, margin]) => (
              <div key={name} className="contents">
                <dt>{name}</dt>
                <dd className="text-right tabular-nums">
                  {amount == null ? "—" : formatCurrency(amount)}
                  {margin != null && ` (${margin}%)`}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </DialogContent>
    </Dialog>
  );
}

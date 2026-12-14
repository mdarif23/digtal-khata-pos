import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { formatCurrency } from "@/lib/format";
import { extractApiError } from "./RuleDialog";
import { simulatePricingApi, type ScenarioInput, type ScenarioMetrics } from "../pricingIntelligence.api";

const selectClass = "h-9 rounded-md border bg-background px-2 text-sm";
const defaults: ScenarioInput = {
  currentPrice: 150, proposedPrice: 170, unitCost: 100, expectedQuantity: 200,
  demandChangePercent: 0, discountPercent: 0, vatPercent: 0, taxTreatment: "exclusive",
  fixedSellingCost: 0, sellingFeePercent: 0, quantityIncrement: "unit",
};
const fields = [
  { key: "currentPrice", label: "Current unit price (৳)", step: 0.01, min: 0 },
  { key: "proposedPrice", label: "Proposed unit price (৳)", step: 0.01, min: 0 },
  { key: "unitCost", label: "Planning unit cost (৳)", step: 0.000001, min: 0 },
  { key: "expectedQuantity", label: "Baseline quantity assumption", step: 0.001, min: 0, max: 1_000_000 },
  { key: "demandChangePercent", label: "Assumed quantity change (%)", step: 0.001, min: -100, max: 1000 },
  { key: "discountPercent", label: "Discount (%)", step: 0.001, min: 0, max: 100 },
  { key: "fixedSellingCost", label: "Selling cost per unit (৳)", step: 0.01, min: 0 },
  { key: "sellingFeePercent", label: "Selling fee (%)", step: 0.001, min: 0, max: 99.999 },
  { key: "vatPercent", label: "VAT (%)", step: 0.001, min: 0, max: 100 },
] as const;

const metrics: { key: keyof ScenarioMetrics; label: string; format?: "percent" | "quantity" }[] = [
  { key: "quantity", label: "Quantity assumption", format: "quantity" },
  { key: "netUnitRevenue", label: "Net revenue per unit" },
  { key: "grossProfitPerUnit", label: "Gross profit per unit" },
  { key: "grossMargin", label: "Gross margin", format: "percent" },
  { key: "contributionPerUnit", label: "Contribution per unit" },
  { key: "contributionMargin", label: "Contribution margin", format: "percent" },
  { key: "netRevenue", label: "Scenario net revenue" },
  { key: "grossProfit", label: "Scenario gross profit" },
  { key: "contribution", label: "Scenario contribution" },
];

export function PriceChangeSimulator({ initial, product }: { initial?: Partial<ScenarioInput> | undefined; product?: string | undefined }) {
  const [input, setInput] = useState<ScenarioInput>({ ...defaults, ...initial });
  const simulation = useMutation({ mutationFn: simulatePricingApi });
  function update<K extends keyof ScenarioInput>(key: K, value: ScenarioInput[K]) {
    setInput((previous) => ({ ...previous, [key]: value }));
    simulation.reset();
  }
  const format = (value: number | null, kind?: "percent" | "quantity") => value == null ? "—"
    : kind === "percent" ? `${value.toFixed(2)}%` : kind === "quantity" ? value.toLocaleString() : formatCurrency(value);
  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_1fr]">
      <Card>
        <CardContent className="space-y-4">
          <div>
            <h2 className="font-semibold">{product ?? "Price change simulator"}</h2>
            <p className="text-sm text-muted-foreground">Compare two prices using your quantity assumptions. The fee is a percentage of revenue after discount and excluding VAT.</p>
          </div>
          <form onSubmit={(event) => { event.preventDefault(); simulation.mutate(input); }}>
            <fieldset disabled={simulation.isPending} className="grid gap-3 sm:grid-cols-2">
              {fields.map(({ key, label, step, min, ...range }) => (
                <label key={key} className="grid gap-1 text-sm">
                  {label}
                  <Input type="number" required min={min} max={"max" in range ? range.max : 100_000_000}
                    step={step} value={input[key]} onChange={(event) => update(key, Number(event.target.value))} />
                </label>
              ))}
              <label className="grid gap-1 text-sm">Entered prices
                <select className={selectClass} value={input.taxTreatment} onChange={(event) => update("taxTreatment", event.target.value as ScenarioInput["taxTreatment"])}>
                  <option value="exclusive">Exclude VAT</option><option value="inclusive">Include VAT</option>
                </select>
              </label>
              <label className="grid gap-1 text-sm">Quantity increments
                <select className={selectClass} value={input.quantityIncrement} onChange={(event) => update("quantityIncrement", event.target.value as ScenarioInput["quantityIncrement"])}>
                  <option value="unit">Whole units</option><option value="fractional">Fractional units (0.001)</option>
                </select>
              </label>
              <div className="flex items-end">
                <Button type="submit">{simulation.isPending ? "Calculating…" : "Compare prices"}</Button>
              </div>
            </fieldset>
          </form>
          {simulation.isError && <p role="alert" className="text-sm text-destructive">{extractApiError(simulation.error, "Could not calculate the scenario.")}</p>}
        </CardContent>
      </Card>
      {simulation.data && (
        <Card>
          <CardContent className="space-y-4">
            <div>
              <h2 className="font-semibold">Scenario comparison</h2>
              <p className="text-sm text-muted-foreground">Estimated results under the assumptions entered.</p>
            </div>
            <table className="w-full text-sm">
              <thead className="border-b text-muted-foreground">
                <tr><th scope="col" className="text-left font-medium">Metric</th><th scope="col" className="p-2 text-right">Current</th><th scope="col" className="p-2 text-right">Proposed</th></tr>
              </thead>
              <tbody>
                {metrics.map(({ key, label, format: kind }) => (
                  <tr key={key} className="border-b">
                    <th scope="row" className="py-2 text-left font-normal">{label}</th>
                    <td className="p-2 text-right tabular-nums">{format(simulation.data.current[key], kind)}</td>
                    <td className="p-2 text-right font-medium tabular-nums">{format(simulation.data.proposed[key], kind)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="rounded-md bg-muted p-3 text-sm" role="status">
              {simulation.data.requiredQuantity == null
                ? "No sales quantity at the proposed price can maintain the positive baseline contribution."
                : <>Quantity needed to maintain baseline contribution <strong className="tabular-nums">{simulation.data.requiredQuantity.toLocaleString()}</strong></>}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useSessionStore } from "@/auth/sessionStore";
import { healthMoney, healthQuantity } from "@/features/inventory-health/inventoryHealth.presentation";
import { getPurchaseWarnings, type PurchaseWarningLine } from "@/features/inventory-health/inventoryOperations.api";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";

export function PurchaseInventoryWarnings({ items }: { items: PurchaseWarningLine[] }) {
  const businessId = useSessionStore((state) => state.businessId);
  const version = useSessionStore((state) => state.version);
  const locationId = useSessionStore((state) => state.activeLocationId);
  const branch = useSessionStore((state) => state.activeLocationName);
  const input = JSON.stringify(items);
  const settled = useDebouncedValue(input, 350);
  const query = useQuery({
    queryKey: ["purchase-inventory-warnings", businessId, version, locationId, settled],
    queryFn: ({ signal }) => getPurchaseWarnings(items, signal),
    enabled: Boolean(businessId && locationId && items.length && items.length <= 500 && settled === input),
    retry: false,
  });
  if (settled !== input || !items.length || !locationId) return null;
  if (query.isError) return <p className="text-xs text-muted-foreground" role="status">Stock warnings are unavailable. You can still save this order.</p>;
  if (!query.data?.warnings.length) return null;
  const { warnings, currency, locationName } = query.data;
  return <aside aria-label="Purchase stock warnings" className="space-y-2 rounded-md border bg-muted/40 p-3 text-sm">
    <h3 className="flex items-center gap-2 font-semibold"><TriangleAlert className="size-4" aria-hidden="true" /> Stock at {locationName ?? branch ?? "the active location"}</h3>
    <p className="text-xs text-muted-foreground">Review these quantities before saving. The check uses the active location’s stock and expected arrivals.</p>
    <ul className="divide-y">
      {warnings.map((warning) => {
        const units = (quantity: number) => healthQuantity(quantity, warning.unitLabel);
        return <li key={warning.variantId} className="space-y-1 py-2">
          <p><strong>{warning.variantName}</strong> · {warning.reason}</p>
          <p className="text-xs text-muted-foreground">
            {units(warning.available)} available · {units(warning.onOrder + warning.inTransit)} incoming · {units(warning.orderQuantity)} on this order · {units(warning.projected)} projected
            {warning.observationDays ? ` · ${units(warning.netSales)} net sold in ${warning.observationDays} days` : ""}
            {warning.coverageDays !== null ? ` · ${Math.round(warning.coverageDays)} days of current stock` : ""}
            {warning.currentExcess !== null && warning.currentExcess > 0 ? ` · ${units(warning.currentExcess)} already above target` : ""}
            {warning.projectedExcess !== null && warning.projectedExcess > 0 ? ` · ${units(warning.projectedExcess)} above target` : ""}
            {warning.deadStockCapital === null ? "" : ` · ${healthMoney(warning.deadStockCapital, currency)} in available dead stock`}
          </p>
        </li>;
      })}
    </ul>
  </aside>;
}

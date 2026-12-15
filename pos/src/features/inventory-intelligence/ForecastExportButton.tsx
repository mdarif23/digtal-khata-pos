import { useEffect, useRef, useState } from "react";
import { isAxiosError } from "axios";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { StockFilters } from "@/features/inventory-health/inventoryHealth.api";
import { exportToCsv } from "@/features/reports/utils/reportUtils";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { checkInventoryExport, type ForecastRow } from "./inventoryIntelligence.api";
import { confidenceLabels, methodLabels, riskFor, riskLabels } from "./inventoryIntelligence.presentation";

interface Props { rows: ForecastRow[]; horizon: number; filters: StockFilters; pending: boolean }

export function ForecastExportButton({ rows, horizon, filters, pending }: Props) {
  const request = useRef<AbortController | null>(null);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setExporting(true);
    setError("");
    try {
      await checkInventoryExport(filters, controller.signal);
      controller.signal.throwIfAborted();
      exportToCsv("inventory-intelligence", [
        "Variant", "SKU", "Location", "Unit", "Available", "Reserved", "Forecast horizon (days)",
        "Forecast demand", "Forecast method", "Confidence", "Stockout risk", "Stockout date", "Order by", "Recommended units",
      ], rows.map(({ stock, forecast, plan, failed }) => [
        stock.variantName, stock.sku, stock.locationName, stock.unitLabel, plan ? plan.availability.available : stock.available,
        plan?.availability.reserved ?? stock.reserved, horizon, forecast?.selected?.horizonUnits,
        forecast?.selected ? methodLabels[forecast.selected.model.method] : null,
        failed ? "Unavailable" : forecast ? confidenceLabels[forecast.confidence.level].label : null,
        riskLabels[riskFor({ stock, forecast, plan, failed })], plan?.stockout?.date, plan?.recommendation.orderBy,
        plan?.recommendation.quantity,
      ]));
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(isAxiosError(failure) && failure.response?.status === 403
          ? "CSV export is unavailable for this account or plan."
          : getErrorMessage(failure));
      }
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setExporting(false);
      }
    }
  }

  return <div className="space-y-1">
    <Button variant="outline" disabled={pending || exporting || !rows.length} onClick={() => void download()}>
      <Download aria-hidden="true" /> {exporting ? "Exporting…" : "Export page CSV"}
    </Button>
    {error && <p role="alert" className="max-w-xs text-xs text-destructive">{error}</p>}
  </div>;
}

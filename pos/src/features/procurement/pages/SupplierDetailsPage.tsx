import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { ArrowLeft, LineChart, NotebookPen, PackageSearch } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { ReportTrendChart } from "@/features/reports/components/ReportChart";
import {
  formatCurrency,
  formatDate,
  formatNumber,
} from "@/lib/format";
import { PriceChangeBadge } from "../components/PriceChangeBadge";
import { SupplierCatalogPanel } from "../components/SupplierCatalogPanel";
import { SupplierPerformancePanel } from "../components/SupplierPerformancePanel";
import { SupplierFinancePanel } from "../components/SupplierFinancePanel";
import { SupplierRiskPanel } from "../components/SupplierRiskPanel";
import { SupplierIssuesPanel } from "../components/SupplierIssuesPanel";
import { formatProcurementAmount } from "../utils/priceMath";
import {
  useSupplierDetail,
  useSupplierPriceHistory,
  useSupplierVariantTrend,
  useUpdateOrderSettings,
} from "../hooks/useProcurement";
import type { SupplierHistoryFilters } from "../api/procurement.api";

const PAGE_SIZE = 20;

/**
 * Supplier Price Monitoring (Smart Procurement Phase 3): this supplier's
 * actual received purchase prices per product, their trend, and the
 * latest recorded quotation — factual reporting only.
 */
export function SupplierDetailsPage() {
  const { supplierId } = useParams();
  const [params] = useSearchParams();
  const issuePurchase = params.get("issuePurchase");
  const id = Number(supplierId);
  const validId = Number.isInteger(id) && id > 0 ? id : 0;

  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [trendVariantId, setTrendVariantId] = useState("");

  const filters = useMemo<SupplierHistoryFilters>(
    () => ({ search: search || undefined, page, limit: PAGE_SIZE }),
    [search, page],
  );

  const detail = useSupplierDetail(validId);
  const history = useSupplierPriceHistory(validId, filters);
  const variantTrendId = trendVariantId ? Number(trendVariantId) : 0;
  const trend = useSupplierVariantTrend(validId, variantTrendId);

  const rows = history.data?.data ?? [];
  const total = history.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // Auto-select the first product for the trend chart.
  useEffect(() => {
    if (!trendVariantId && rows.length > 0) {
      setTrendVariantId(String(rows[0]!.variantId));
    }
  }, [rows, trendVariantId]);

  const chartData = useMemo(
    () =>
      (trend.data ?? []).filter((event) => event.currency === trend.data?.at(-1)?.currency).map((event) => ({
        date: event.receivedOn,
        price: event.unitCost,
      })),
    [trend.data],
  );

  const supplier = detail.data?.supplier;
  const stats = detail.data?.stats;

  const { hasPermission } = usePermissions();
  const canEditSettings = hasPermission("suppliers.edit");
  const updateOrderSettings = useUpdateOrderSettings();
  const [settingsEnabled, setSettingsEnabled] = useState(false);
  const [minOrder, setMinOrder] = useState("");
  const [targetOrder, setTargetOrder] = useState("");
  const [settingsNotes, setSettingsNotes] = useState("");
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  useEffect(() => {
    if (detail.data && !settingsLoaded) {
      setSettingsEnabled(detail.data.supplier.orderSettingsEnabled);
      setMinOrder(
        detail.data.supplier.minimumOrderValue === null
          ? ""
          : String(detail.data.supplier.minimumOrderValue),
      );
      setTargetOrder(
        detail.data.supplier.targetOrderValue === null
          ? ""
          : String(detail.data.supplier.targetOrderValue),
      );
      setSettingsNotes(detail.data.supplier.orderSettingsNotes ?? "");
      setSettingsLoaded(true);
    }
  }, [detail.data, settingsLoaded]);

  const saveOrderSettings = async () => {
    if (!supplier) return;
    const minValue = minOrder.trim() === "" ? null : Number(minOrder);
    const targetValue = targetOrder.trim() === "" ? null : Number(targetOrder);
    if ((minValue !== null && (!Number.isFinite(minValue) || minValue < 0)) ||
        (targetValue !== null && (!Number.isFinite(targetValue) || targetValue < 0))) {
      toast.add({
        type: "error",
        title: "Invalid amounts",
        description: "Order values must be positive numbers.",
      });
      return;
    }
    try {
      const saved = await updateOrderSettings.mutateAsync({
        supplierId: supplier.id,
        payload: {
          minimumOrderValue: minValue,
          targetOrderValue: targetValue,
          orderSettingsEnabled: settingsEnabled,
          orderSettingsNotes: settingsNotes.trim() || null,
        },
      });
      setSettingsEnabled(saved.supplier.orderSettingsEnabled);
      setMinOrder(
        saved.supplier.minimumOrderValue === null
          ? ""
          : String(saved.supplier.minimumOrderValue),
      );
      setTargetOrder(
        saved.supplier.targetOrderValue === null
          ? ""
          : String(saved.supplier.targetOrderValue),
      );
      toast.add({
        type: "success",
        title: "Order settings saved",
        description: settingsEnabled
          ? "Reorder drafts will show this supplier's minimum and target."
          : "Order-value tracking is disabled for this supplier.",
      });
    } catch (err) {
      toast.add({
        type: "error",
        title: "Could not save order settings",
        description: getErrorMessage(err),
      });
    }
  };

  if (detail.isError) {
    return (
      <PageContainer width="narrow">
        <BackButton />
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"
        >
          Could not load the supplier. {getErrorMessage(detail.error)}
        </div>
      </PageContainer>
    );
  }

  return (
    <PageContainer width="narrow">
      <BackButton />

      <PageHeader
        title={
          detail.isLoading
            ? "Supplier"
            : (supplier?.name ?? "Supplier")
        }
        description={
          supplier
            ? [
                supplier.phone,
                supplier.email,
                supplier.address ?? "No address on file",
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined
        }
        actions={
          detail.isLoading ? (
            <Skeleton className="h-6 w-24" />
          ) : (
            <StatusBadge tone={supplier?.status === "active" ? "success" : "neutral"}>
              {supplier?.status ?? "Unknown"}
            </StatusBadge>
          )
        }
      />

      {supplier && hasPermission("purchases.view") && <SupplierCatalogPanel supplierId={supplier.id} canEdit={canEditSettings} />}
      {supplier && hasPermission("purchases.view") && <SupplierPerformancePanel supplierId={supplier.id} canManage={hasPermission("suppliers.manage_scorecards")} />}
      {supplier && hasPermission("suppliers.view_ledger") && <SupplierFinancePanel supplierId={supplier.id} />}
      {supplier && hasPermission("purchases.view") && <SupplierRiskPanel supplierId={supplier.id} canManage={hasPermission("suppliers.manage_risk")} />}
      {supplier && hasPermission("purchases.view") && hasPermission("suppliers.view_issues") && <SupplierIssuesPanel supplierId={supplier.id}
        canManage={hasPermission("suppliers.manage_issues")} {...(issuePurchase ? { purchaseNumber: issuePurchase } : {})} />}

      <Card>
        <CardContent className="grid grid-cols-2 gap-3 pt-6 md:grid-cols-4">
          <StatCard
            label="Received purchases"
            value={detail.isLoading ? null : formatNumber(stats?.purchaseCount ?? 0)}
          />
          <StatCard
            label="Received value"
            value={detail.isLoading ? null : formatProcurementAmount(stats?.totalReceivedValue, stats?.currency)}
          />
          <StatCard
            label="Products supplied"
            value={detail.isLoading ? null : formatNumber(stats?.productCount ?? 0)}
          />
          <StatCard
            label="Last purchase"
            value={detail.isLoading ? null : formatDate(stats?.lastPurchaseDate)}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <NotebookPen aria-hidden className="size-4" />
            Order settings
          </CardTitle>
          <CardDescription>
            The supplier's minimum order value and your own target order
            value are independent — reorder drafts check both. Never
            enforced: you can always order below the minimum with a
            warning.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-4">
            <label className="flex items-center gap-3 text-sm font-medium">
              <Switch
                checked={settingsEnabled}
                disabled={!canEditSettings || detail.isLoading}
                onCheckedChange={(checked) =>
                  setSettingsEnabled(checked === true)
                }
              />
              {settingsEnabled ? "Tracking on" : "Tracking off"}
            </label>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                Supplier minimum order (৳)
              </span>
              <Input
                aria-label="Supplier minimum order value"
                type="number"
                step="0.01"
                min="0"
                className="w-40"
                value={minOrder}
                disabled={!canEditSettings}
                onChange={(event) => setMinOrder(event.target.value)}
                placeholder="e.g. 10000"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                Your target order (৳)
              </span>
              <Input
                aria-label="Business target order value"
                type="number"
                step="0.01"
                min="0"
                className="w-40"
                value={targetOrder}
                disabled={!canEditSettings}
                onChange={(event) => setTargetOrder(event.target.value)}
                placeholder="e.g. 12000"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={!canEditSettings || updateOrderSettings.isPending}
              onClick={() => void saveOrderSettings()}
            >
              Save settings
            </Button>
          </div>
          <Textarea
            aria-label="Order settings notes"
            rows={2}
            placeholder="Notes (e.g. bargaining context, delivery terms)…"
            value={settingsNotes}
            disabled={!canEditSettings}
            onChange={(event) => setSettingsNotes(event.target.value)}
          />
          {!canEditSettings ? (
            <p className="text-xs text-muted-foreground">
              Only users with supplier editing permission can change these
              settings.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Price history</CardTitle>
          <CardDescription>
            This supplier's actual received purchase prices per product,
            with the latest recorded quotation beside them. Change badges
            report the latest price against this supplier's previous price.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Input
            aria-label="Search supplier products"
            placeholder="Search product or SKU…"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
          {history.isError ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"
            >
              Could not load the price history. {getErrorMessage(history.error)}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Product</TableHead>
                    <TableHead className="text-right">Latest</TableHead>
                    <TableHead className="text-right">Latest quotation</TableHead>
                    <TableHead className="text-right">Previous</TableHead>
                    <TableHead className="text-center">Change</TableHead>
                    <TableHead className="text-right">Lowest</TableHead>
                    <TableHead className="text-right">Highest</TableHead>
                    <TableHead className="text-right">Average</TableHead>
                    <TableHead className="text-right">Purchases</TableHead>
                    <TableHead>Last purchase</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {history.isLoading
                    ? Array.from({ length: 4 }).map((_, index) => (
                        <TableRow key={index}>
                          {Array.from({ length: 10 }).map((_, cell) => (
                            <TableCell key={cell}>
                              <Skeleton className="h-4 w-full" />
                            </TableCell>
                          ))}
                        </TableRow>
                      ))
                    : rows.length === 0
                      ? (
                          <TableRow>
                            <TableCell colSpan={10} className="py-6">
                              <EmptyState
                                icon={PackageSearch}
                                title="No received purchases from this supplier yet"
                                description="Prices appear once purchases are received."
                                className="border-0 bg-transparent"
                              />
                            </TableCell>
                          </TableRow>
                        )
                      : rows.map((row) => (
                          <TableRow key={row.variantId}>
                            <TableCell>
                              <div className="flex flex-col">
                                <span className="font-medium">{row.productName}</span>
                                <span className="text-xs text-muted-foreground">
                                  {row.sku ?? "—"}
                                  {row.unitName ? ` · ${row.unitName}` : ""}
                                </span>
                              </div>
                            </TableCell>
                            <TableCell className="text-right font-medium tabular-nums">
                              {formatProcurementAmount(row.latestPrice, row.currency)}
                            </TableCell>
                            <TableCell className="text-right text-muted-foreground tabular-nums">
                              {row.latestQuotation !== null ? (
                                <div className="flex flex-col">
                                  <span>{formatCurrency(row.latestQuotation)}</span>
                                  <span className="text-xs text-muted-foreground">
                                    quoted {formatDate(row.lastObservationDate)}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right text-muted-foreground tabular-nums">
                              {formatProcurementAmount(row.previousPrice, row.currency)}
                            </TableCell>
                            <TableCell className="text-center">
                              <PriceChangeBadge value={row.priceChangePercent} />
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatProcurementAmount(row.lowestPrice, row.currency)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatProcurementAmount(row.highestPrice, row.currency)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatProcurementAmount(row.averagePrice, row.currency)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatNumber(row.purchaseCount)}
                            </TableCell>
                            <TableCell>{formatDate(row.lastPurchaseDate)}</TableCell>
                          </TableRow>
                        ))}
                </TableBody>
              </Table>
            </div>
          )}
          <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1 || history.isLoading}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
            >
              Previous
            </Button>
            <span>
              Page {page} of {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= totalPages || history.isLoading}
              onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
            >
              Next
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <LineChart aria-hidden className="size-4" />
            Price trend
          </CardTitle>
          <CardDescription>
            This supplier's received unit cost for the selected product,
            oldest to newest.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Select
            items={rows.map((row) => ({
              value: String(row.variantId),
              label: `${row.productName}${row.sku ? ` · ${row.sku}` : ""}`,
            }))}
            value={trendVariantId}
            onValueChange={(value) => setTrendVariantId(value ?? "")}
          >
            <SelectTrigger aria-label="Select product for trend" className="sm:w-72">
              <SelectValue placeholder="Select a product" />
            </SelectTrigger>
            <SelectContent>
              {rows.map((row) => (
                <SelectItem key={row.variantId} value={String(row.variantId)}>
                  {row.productName}
                  {row.sku ? ` · ${row.sku}` : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {trend.isLoading ? (
            <Skeleton className="h-64 w-full" />
          ) : (
            <ReportTrendChart
              data={chartData}
              xKey="date"
              lines={[
                { key: "price", name: trend.data?.at(-1)?.currency ? `Unit cost (${trend.data.at(-1)?.currency})` : "Unit cost",
                  color: "#0284c7", isCurrency: trend.data?.at(-1)?.currency === "BDT" },
              ]}
              height={256}
            />
          )}
        </CardContent>
      </Card>
    </PageContainer>
  );
}

function BackButton() {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="w-fit"
      render={<Link to="/suppliers" />}
    >
      <ArrowLeft aria-hidden className="size-4" />
      Back to Suppliers
    </Button>
  );
}

function StatCard({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border p-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-sm font-semibold tabular-nums">{value ?? "—"}</span>
    </div>
  );
}

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { CatalogMultiSelect } from "../components/CatalogMultiSelect";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { StatusBadge } from "@/components/common/StatusBadge";
import { formatCurrency } from "@/lib/format";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionStore } from "@/auth/sessionStore";
import { toast } from "@/components/ui/toast";
import { extractApiError } from "../components/RuleDialog";
import { useBulkUpdate } from "../hooks/usePricing";
import { useProductSelectOptionsQuery } from "@/features/products/hooks/useProductOptions";
import { useProductsQuery } from "@/features/products/hooks/useProducts";
import type { BulkOperation, BulkRow } from "../pricing.types";

interface BulkFilters {
  variantIds?: number[];
  categoryIds?: number[];
  productIds?: number[];
  brandIds?: number[];
  supplierIds?: number[];
  stockedAtLocation?: boolean;
  search?: string;
  operation: BulkOperation;
  quantityPerVariant: number;
}

/**
 * Bulk price update wizard (Phase 8): filter the catalog, preview every
 * recommendation (with per-row blocked reasons — cost-unavailable rows are
 * never priced from nothing), then apply. Every applied write lands in the
 * price history with source 'bulk'.
 */
export function BulkUpdatePage() {
  const { hasPermission } = usePermissions();
  const canSeeCost = hasPermission("products.view_cost");
  const locationName = useSessionStore((state) => state.activeLocationName);
  const bulk = useBulkUpdate();
  const productsQuery = useProductsQuery();
  const categoriesQuery = useProductSelectOptionsQuery();
  const products = productsQuery.data ?? [];
  const categories = categoriesQuery.data?.categories ?? [];

  const [variantIds, setVariantIds] = useState<number[]>([]);
  const [categoryIds, setCategoryIds] = useState<number[]>([]);
  const [productIds, setProductIds] = useState<number[]>([]);
  const [brandIds, setBrandIds] = useState<number[]>([]);
  const [supplierIds, setSupplierIds] = useState<number[]>([]);
  const [stockedAtLocation, setStockedAtLocation] = useState(false);
  const [method, setMethod] = useState<BulkOperation["method"]>("rule");
  const [adjustment, setAdjustment] = useState("");
  const [quantity, setQuantity] = useState("");
  const [requestApproval, setRequestApproval] = useState(false);
  const [search, setSearch] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<BulkRow[]>([]);
  const [confirmation, setConfirmation] = useState<{ filters: BulkFilters; token: string } | null>(null);
  const [applying, setApplying] = useState(false);

  const categoryOptions = useMemo(
    () => categories.map((category) => ({ id: category.value, label: category.label })),
    [categories],
  );
  const productOptions = useMemo(
    () => products.map((product) => ({ id: product.id, label: product.name })),
    [products],
  );
  const variantOptions = useMemo(
    () =>
      products.flatMap((product) =>
        product.variants.flatMap((variant) =>
          typeof variant.id === "number"
            ? [
                {
                  id: variant.id,
                label: [
                  product.name,
                  variant.options?.map((option) => option.value).join(", "),
                  variant.sku,
                ]
                  .filter(Boolean)
                  .join(" - "),
                },
              ]
            : [],
        ),
      ),
    [products],
  );

  function buildFilters(): BulkFilters {
    return {
      ...(variantIds.length ? { variantIds } : {}),
      ...(categoryIds.length ? { categoryIds } : {}),
      ...(productIds.length ? { productIds } : {}),
      ...(brandIds.length ? { brandIds } : {}),
      ...(supplierIds.length ? { supplierIds } : {}),
      ...(stockedAtLocation ? { stockedAtLocation } : {}),
      ...(search.trim() ? { search: search.trim() } : {}),
      operation: method === "rule" ? { method } : { method, value: Number(adjustment) },
      quantityPerVariant: Number(quantity),
    };
  }

  function clearPreview() {
    setPreview([]);
    setConfirmation(null);
  }

  function updateFilter(update: () => void) {
    update();
    clearPreview();
  }

  async function runPreview() {
    const filters = buildFilters();
    try {
      clearPreview();
      const result = await bulk.mutateAsync({ ...filters, dryRun: true });
      setPreview(result.rows);
      if (result.previewToken) setConfirmation({ filters, token: result.previewToken });
      toast.add({
        type: "success",
        description: `${result.rows.filter((r) => r.changed && !r.blockedReason).length} of ${result.rows.length} variants would change.`,
      });
    } catch (err) {
      toast.add({
        type: "error",
        description: extractApiError(err, "Preview failed."),
        priority: "high",
      });
    }
  }

  async function apply() {
    if (!confirmation || !reason.trim()) return;
    if (!window.confirm(`${requestApproval ? "Request approval for" : "Apply"} ${changedCount} catalog price change(s)?`)) {
      return;
    }
    setApplying(true);
    try {
      const result = await bulk.mutateAsync({
        ...confirmation.filters,
        dryRun: false,
        reason: reason.trim(),
        previewToken: confirmation.token,
        requestApproval,
      });
      setPreview(result.rows);
      setConfirmation(null);
      toast.add({
        type: "success",
        description: result.submittedCount ? `${result.submittedCount} change(s) sent for approval.`
          : `${result.appliedCount} price(s) applied. View the changes in Price History.`,
      });
    } catch (err) {
      setConfirmation(null);
      toast.add({
        type: "error",
        description: extractApiError(err, "Apply failed."),
        priority: "high",
      });
    } finally {
      setApplying(false);
    }
  }

  const changedCount = preview.filter((r) => r.changed && !r.blockedReason && !r.applied && !r.submitted).length;
  const catalogError = productsQuery.error ?? categoriesQuery.error;
  const catalogLoading = productsQuery.isPending || categoriesQuery.isPending;
  const selectorsDisabled = catalogLoading || bulk.isPending || applying;
  const hasFilters =
    categoryIds.length > 0 ||
    productIds.length > 0 ||
    variantIds.length > 0 ||
    brandIds.length > 0 || supplierIds.length > 0 || stockedAtLocation ||
    search.trim().length > 0;

  return (
    <PageContainer width="wide">
      <PageHeader
        title="Bulk price update"
        description="Preview catalog price adjustments and review the margin impact before applying or submitting them for approval."
      />
      <Card>
        <CardContent className="space-y-3">
          <div className="space-y-1">
            <p className="text-sm font-medium">Choose what to update</p>
            <p className="text-xs text-muted-foreground">
              Multiple choices in one picker match any of those items; filters
              across pickers and name search narrow the results together.
              Choose at least one filter. Preview is limited to 500 matching
              variants.
            </p>
          </div>
          {catalogError && (
            <p role="alert" className="text-sm text-destructive">
              {catalogError instanceof Error
                ? `Could not load product and category options: ${catalogError.message} You can still search by product name.`
                : "Could not load product and category options. You can still search by product name."}
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <CatalogMultiSelect
              label="Categories"
              placeholder="Search categories..."
              emptyMessage="No categories found."
              options={categoryOptions}
              selectedIds={categoryIds}
              onChange={(ids) => updateFilter(() => setCategoryIds(ids))}
              disabled={selectorsDisabled}
              maxSelections={100}
            />
            <CatalogMultiSelect
              label="Products"
              placeholder="Search products..."
              emptyMessage="No products found."
              options={productOptions}
              selectedIds={productIds}
              onChange={(ids) => updateFilter(() => setProductIds(ids))}
              disabled={selectorsDisabled}
              maxSelections={500}
            />
            <CatalogMultiSelect
              label="Variants"
              placeholder="Search product or SKU..."
              emptyMessage="No variants found."
              options={variantOptions}
              selectedIds={variantIds}
              onChange={(ids) => updateFilter(() => setVariantIds(ids))}
              disabled={selectorsDisabled}
              maxSelections={500}
            />
            <CatalogMultiSelect label="Brands" placeholder="Search brands" emptyMessage="No brands found."
              options={(categoriesQuery.data?.brands ?? []).map(({ value, label }) => ({ id: value, label }))}
              selectedIds={brandIds} onChange={(ids) => updateFilter(() => setBrandIds(ids))}
              disabled={selectorsDisabled} maxSelections={100} />
            <CatalogMultiSelect label="Suppliers with received purchases" placeholder="Search suppliers" emptyMessage="No suppliers found."
              options={(categoriesQuery.data?.suppliers ?? []).map(({ value, label }) => ({ id: value, label }))}
              selectedIds={supplierIds} onChange={(ids) => updateFilter(() => setSupplierIds(ids))}
              disabled={selectorsDisabled} maxSelections={100} />
            <div className="space-y-1.5">
              <Label htmlFor="bulk-search">Product name or SKU contains</Label>
              <Input
                id="bulk-search"
                placeholder="e.g. soap"
                value={search}
                disabled={selectorsDisabled}
                onChange={(e) => updateFilter(() => setSearch(e.target.value))}
              />
            </div>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input type="checkbox" checked={stockedAtLocation} disabled={selectorsDisabled || !locationName}
                onChange={(e) => updateFilter(() => setStockedAtLocation(e.target.checked))} />
              Use inventory and costs at {locationName ?? "the selected location"}. Applied catalog prices are business-wide.
            </label>
            <label className="grid gap-1.5 text-sm">Adjustment
              <select className="h-9 rounded-md border bg-background px-2" value={method} disabled={selectorsDisabled}
                onChange={(e) => updateFilter(() => setMethod(e.target.value as BulkOperation["method"]))}>
                <option value="rule">Recalculate from pricing rules</option>
                <option value="percentage">Change by percentage</option>
                <option value="amount">Change by amount</option>
                <option value="markup">Set target markup</option>
                <option value="margin">Set target gross margin</option>
              </select>
            </label>
            {method !== "rule" && <label className="grid gap-1.5 text-sm">
              {method === "amount" ? "Amount (৳)" : "Percentage"}
              <Input type="number" step={method === "amount" ? "0.01" : "0.001"} value={adjustment}
                disabled={selectorsDisabled} onChange={(e) => updateFilter(() => setAdjustment(e.target.value))} />
            </label>}
            <label className="grid gap-1.5 text-sm">Assumed quantity per variant
              <Input type="number" min={0} max={100_000} step="0.001" placeholder="Optional" value={quantity}
                disabled={selectorsDisabled} onChange={(e) => updateFilter(() => setQuantity(e.target.value))} />
            </label>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="bulk-reason">Reason (recorded in the price history)</Label>
              <Input
                id="bulk-reason"
                placeholder="e.g. supplier price increase, March list"
                value={reason}
                disabled={selectorsDisabled}
                maxLength={300}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={requestApproval}
            disabled={selectorsDisabled} onChange={(e) => setRequestApproval(e.target.checked)} />Request approval from another manager</label>
          <div className="flex gap-2">
            <Button
              onClick={() => void runPreview()}
              disabled={
                bulk.isPending || applying || catalogLoading || !hasFilters || (method !== "rule" && !adjustment.trim())
              }
            >
              Preview
            </Button>
            <Button
              disabled={
                applying ||
                confirmation === null || !reason.trim() ||
                preview.length === 0 ||
                changedCount === 0
              }
              onClick={() => void apply()}
            >
              {requestApproval ? "Submit for approval" : "Apply"} {changedCount > 0 ? `(${changedCount})` : ""}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={
                selectorsDisabled ||
                !hasFilters
              }
              onClick={() => {
                setCategoryIds([]);
                setProductIds([]);
                setVariantIds([]);
                setBrandIds([]);
                setSupplierIds([]);
                setStockedAtLocation(false);
                setSearch("");
                clearPreview();
              }}
            >
              Clear filters
            </Button>
          </div>

          {preview.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm">{preview.length} matched · {changedCount} ready · {preview.filter((row) => row.blockedReason).length} blocked</p>
              {preview.some((row) => row.estimatedRevenueChange != null) && <p className="text-sm text-muted-foreground">
                At the assumed quantity, estimated net revenue change is {formatCurrency(preview.reduce((sum, row) => sum + (row.estimatedRevenueChange ?? 0), 0))}.
                {canSeeCost && ` Estimated gross profit change for variants with cost data is ${formatCurrency(preview.reduce((sum, row) => sum + (row.estimatedProfitChange ?? 0), 0))}.`}
              </p>}
              <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader className="bg-muted/50">
                  <TableRow>
                    <TableHead>Product</TableHead>
                    <TableHead>Source</TableHead>
                    {canSeeCost && <TableHead className="text-right">Cost</TableHead>}
                    <TableHead className="text-right">Current → recommended</TableHead>
                    {canSeeCost && <TableHead className="text-right">Gross margin</TableHead>}
                    <TableHead>Result</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.map((row) => (
                    <TableRow key={row.variantId}>
                      <TableCell>
                        <div className="font-medium">{row.variantName}</div>
                        {row.sku && <div className="text-xs text-muted-foreground">{row.sku}</div>}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{row.sourceLabel}</TableCell>
                      {canSeeCost && (
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {row.cost != null ? formatCurrency(row.cost) : "—"}
                        </TableCell>
                      )}
                      <TableCell className="text-right font-mono tabular-nums">
                        {formatCurrency(row.currentPrice)} →{" "}
                        <span className="font-semibold">
                          {row.recommended != null ? formatCurrency(row.recommended) : "—"}
                        </span>
                      </TableCell>
                      {canSeeCost && <TableCell className="text-right text-xs tabular-nums">
                        {row.currentMargin == null ? "—" : `${row.currentMargin.toFixed(2)}%`} → {row.proposedMargin == null ? "—" : `${row.proposedMargin.toFixed(2)}%`}
                      </TableCell>}
                      <TableCell>
                        {row.blockedReason ? (
                          <StatusBadge tone="danger">{row.blockedReason}</StatusBadge>
                        ) : row.applied ? (
                          <StatusBadge tone="success">Applied</StatusBadge>
                        ) : row.submitted ? (
                          <StatusBadge tone="info">Awaiting approval</StatusBadge>
                        ) : row.changed ? (
                          <StatusBadge tone="info">Ready</StatusBadge>
                        ) : (
                          <StatusBadge tone="neutral">Unchanged</StatusBadge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </PageContainer>
  );
}

import { useState } from "react";
import { Link, useNavigate } from "react-router";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { BellRing } from "lucide-react";
import { usePermissions } from "@/hooks/usePermissions";
import { usePatchDemandStatus, usePatchDemandRequest, useDemandDetail } from "../hooks/useDemand.js";
import { DemandNotifyDialog } from "./DemandNotifyDialog.js";
import { DemandLevelBadge, DemandStatusBadge, TrendBadge } from "./DemandBadges.js";
import { DemandLinkProductDialog } from "./DemandLinkProductDialog.js";
import { DemandPurchaseOrderDialog } from "./DemandPurchaseOrderDialog.js";
import { availabilityLabel, availableTransitions, demandStatusLabel } from "../lib/demand-format.js";
import type { DemandListRow } from "../types/demand.types.js";

/**
 * Demand details drawer: the full picture of one requested product —
 * metrics, workflow actions, the customer requests timeline (immutable
 * history) and status history, plus live per-location stock once a
 * product is linked (phase 3 adds the linking actions).
 */

const INTEREST_LABELS: Record<string, string> = {
  none: "Just asked",
  interested: "Wants to buy",
  wants_notification: "Notify when available",
  no_longer_interested: "No longer interested",
};

export function DemandDetailsDrawer({
  demand,
  open,
  onOpenChange,
  onMerge,
}: {
  demand: DemandListRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMerge: (demand: DemandListRow) => void;
}) {
  const detailQuery = useDemandDetail(demand?.id ?? 0, open && demand !== null);
  const patchStatus = usePatchDemandStatus();
  const { hasPermission } = usePermissions();
  const navigate = useNavigate();
  const [reason, setReason] = useState("");
  const [linkOpen, setLinkOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [poOpen, setPoOpen] = useState(false);
  const canManage = hasPermission("demand.manage");
  const canPurchase = hasPermission("demand.purchase.manage");
  const canNotify = hasPermission("demand.notify.manage");
  const patchRequest = usePatchDemandRequest();
  const canCreateProduct = hasPermission("products.create");

  const closeAndReset = () => {
    setReason("");
    onOpenChange(false);
  };

  const transition = async (status: string, actionLabel: string) => {
    if (!demand) return;
    try {
      await patchStatus.mutateAsync({
        id: demand.id,
        status,
        ...(reason.trim() && { reason: reason.trim() }),
      });
      toast.add({
        type: "success",
        title: `${demand.name} → ${actionLabel}`,
      });
      setReason("");
    } catch (error) {
      toast.add({
        type: "error",
        title: "Could not update the demand",
        description: getErrorMessage(error),
      });
    }
  };

  const detail = detailQuery.data;

  return (
    <Sheet open={open} onOpenChange={closeAndReset}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{demand?.name ?? "Demand details"}</SheetTitle>
          <SheetDescription>
            {demand
              ? `${demand.categoryName ?? demand.brandName ?? "No category"} · ${demand.locationsCount} location${demand.locationsCount === 1 ? "" : "s"}`
              : "Loading…"}
          </SheetDescription>
        </SheetHeader>

        {detailQuery.isPending ? (
          <div className="space-y-3 p-4">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : detailQuery.isError || !detail ? (
          <div className="p-4 text-sm text-destructive">
            {getErrorMessage(detailQuery.error)}
          </div>
        ) : (
          <div className="space-y-6 px-4 pb-8">
            {/* Headline: level + status are separate concepts. */}
            <div className="flex flex-wrap items-center gap-2">
              <DemandLevelBadge level={detail.demand.level} />
              {detail.trend ? <TrendBadge trend={detail.trend} /> : null}
              <DemandStatusBadge status={detail.demand.status} />
              <span className="text-xs text-muted-foreground">
                {availabilityLabel(detail.demand.availabilityClass)}
              </span>
            </div>

            {/* Metrics — request count ≠ quantity ≠ customers. */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {[
                { label: "Requests", value: detail.demand.requestCount },
                { label: "Unique customers", value: detail.demand.uniqueCustomerCount },
                { label: "Anonymous", value: detail.demand.anonymousRequestCount },
                { label: "Units requested", value: detail.demand.totalRequestedQuantity },
                { label: "Confirmed interest", value: detail.demand.confirmedInterestCount },
                { label: "Locations", value: demand?.locationsCount ?? 0 },
              ].map((metric) => (
                <div
                  key={metric.label}
                  className="rounded-lg border border-border bg-muted/30 px-3 py-2"
                >
                  <p className="text-xs text-muted-foreground">{metric.label}</p>
                  <p className="text-lg font-semibold tabular-nums">{metric.value}</p>
                </div>
              ))}
            </div>
            {detail.demand.estimatedBudgetMax !== null ? (
              <p className="text-xs text-muted-foreground">
                Customers mentioned budgets up to{" "}
                {formatCurrency(detail.demand.estimatedBudgetMax)}.
              </p>
            ) : null}

            {/* Workflow actions (permission-gated; backend re-verifies). */}
            {canManage ? (
              <div className="space-y-2 rounded-lg border border-border p-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Workflow
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {availableTransitions(detail.demand.status).map((next) => (
                    <Button
                      key={next}
                      size="sm"
                      variant="outline"
                      disabled={patchStatus.isPending}
                      onClick={() => transition(next, demandStatusLabel(next))}
                    >
                      {demandStatusLabel(next)}
                    </Button>
                  ))}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={detail.demand.mergedIntoId != null}
                    onClick={() => demand && onMerge(demand)}
                  >
                    Merge…
                  </Button>
                </div>
                {/* Catalog bridge (Phase 3): link an existing product or
                    open the Add Product page prefilled from this demand. */}
                {!detail.demand.productId ? (
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setLinkOpen(true)}
                    >
                      Link product
                    </Button>
                    {canCreateProduct && demand ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          onOpenChange(false);
                          navigate("/product/addproduct", {
                            state: {
                              demandPrefill: {
                                demandId: demand.id,
                                name: demand.name,
                                categoryId: demand.categoryId,
                                brandId: demand.brandId,
                                modelSpec: demand.modelSpec,
                              },
                            },
                          });
                        }}
                      >
                        Add to catalog
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {/* Purchase bridge (Phase 3): advisory-only order creation. */}
                {canPurchase &&
                detail.demand.status === "approved" &&
                detail.demand.productId ? (
                  <Button size="sm" onClick={() => setPoOpen(true)}>
                    Create purchase order
                  </Button>
                ) : null}
                {/* Customer notifications (Phase 4): only once stock is real. */}
                {canNotify &&
                detail.demand.status === "available" &&
                detail.demand.confirmedInterestCount > 0 ? (
                  <Button size="sm" variant="outline" onClick={() => setNotifyOpen(true)}>
                    <BellRing className="size-4" aria-hidden="true" />
                    Notify customers
                  </Button>
                ) : null}
                <div className="space-y-1">
                  <Label htmlFor="demand-transition-reason" className="text-xs text-muted-foreground">
                    Reason (optional, recorded in history)
                  </Label>
                  <Textarea
                    id="demand-transition-reason"
                    rows={2}
                    className="resize-none"
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="e.g. supplier confirmed availability"
                  />
                </div>
              </div>
            ) : null}

            {/* Purchase order summary once one is created. */}
            {detail.linkedPurchase ? (
              <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Purchase order
                </p>
                <p className="mt-0.5 font-medium">
                  {detail.linkedPurchase.purchaseOrderNumber}{" "}
                  <span className="font-normal text-muted-foreground">
                    · {detail.linkedPurchase.status.replace(/_/g, " ")}
                    {detail.linkedPurchase.supplierName
                      ? ` · ${detail.linkedPurchase.supplierName}`
                      : ""}
                  </span>
                </p>
              </div>
            ) : null}

            {/* Supplier purchase history (derived, read-only hints). */}
            {detail.supplierHints && detail.supplierHints.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Supplier history
                </p>
                <ul className="divide-y divide-border overflow-hidden rounded-lg border">
                  {detail.supplierHints.map((hint) => (
                    <li
                      key={hint.supplierId ?? hint.supplierName}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                    >
                      <span className="truncate">{hint.supplierName ?? "—"}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        last {formatCurrency(hint.lastPurchasePrice)}
                        {hint.leadTimeDays !== null ? ` · ~${hint.leadTimeDays}d` : ""}
                      </span>
                        {hint.priceHistory.length > 1 ? (
                          <span className="block text-right">
                            prices: {hint.priceHistory.map((price) => formatCurrency(price)).join(" → ")}
                          </span>
                        ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* Live stock once a product is linked. */}
            {detail.stockByLocation ? (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Stock now (linked product)
                </p>
                <ul className="divide-y divide-border overflow-hidden rounded-lg border">
                  {detail.stockByLocation.map((stock) => (
                    <li
                      key={stock.locationId}
                      className="flex items-center justify-between px-3 py-2 text-sm"
                    >
                      <span>{stock.locationName}</span>
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="tabular-nums font-medium">{stock.quantity} in stock</span>
                        {detail.demand.variantId && hasPermission("reports.inventory.view") &&
                          <Link className="underline underline-offset-2"
                            to={`/inventory-intelligence/variants/${detail.demand.variantId}?branch=${stock.locationId}`}>View forecast</Link>}
                        {detail.demand.variantId && hasPermission("reports.inventory.view") && hasPermission("purchases.view") &&
                          <Link className="underline underline-offset-2"
                            to={`/inventory-intelligence/purchase-planning?variant=${detail.demand.variantId}&branch=${stock.locationId}`}>Compare suppliers</Link>}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* Customer requests — immutable history. */}
            <div className="space-y-1.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Customer requests ({detail.requestsTotal})
              </p>
              <ul className="divide-y divide-border overflow-hidden rounded-lg border">
                {detail.requests.map((request) => (
                  <li key={request.id} className="space-y-1 px-3 py-2 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">
                        {request.customerName ??
                          request.anonymousName ??
                          "Walk-in customer"}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatDateTime(request.createdAt)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                      <span>×{request.quantity}</span>
                      <span>{request.locationName ?? "—"}</span>
                      {canManage ? (
                        <select
                          aria-label="Interest status"
                          value={request.interestStatus}
                          disabled={patchRequest.isPending}
                          onChange={(event) => {
                            patchRequest.mutate({
                              demandId: detail.demand.id,
                              requestId: request.id,
                              interestStatus: event.target.value,
                            });
                          }}
                          className="rounded border border-border bg-background px-1.5 py-0.5 text-xs"
                        >
                          {Object.entries(INTEREST_LABELS).map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span>
                          {INTEREST_LABELS[request.interestStatus] ??
                            request.interestStatus}
                        </span>
                      )}
                      {request.notificationSentAt ? (
                        <span className="rounded bg-success/10 px-1.5 py-0.5 text-success">
                          Notified {formatDateTime(request.notificationSentAt)}
                        </span>
                      ) : null}
                      {request.estimatedBudget !== null ? (
                        <span>budget {formatCurrency(request.estimatedBudget)}</span>
                      ) : null}
                      <span>by {request.recordedByName ?? "—"}</span>
                    </div>
                    {request.notes ? (
                      <p className="text-xs text-muted-foreground italic">
                        “{request.notes}”
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>

            {/* Status history. */}
            <div className="space-y-1.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Status history
              </p>
              <ol className="space-y-1.5">
                {detail.history.map((entry) => (
                  <li key={entry.id} className="flex items-start justify-between gap-2 text-sm">
                    <div className="min-w-0">
                      <p>
                        {entry.fromStatus
                          ? `${demandStatusLabel(entry.fromStatus as never)} → ${demandStatusLabel(entry.toStatus as never)}`
                          : `Recorded as ${demandStatusLabel(entry.toStatus as never)}`}
                      </p>
                      {entry.reason ? (
                        <p className="truncate text-xs text-muted-foreground">{entry.reason}</p>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {formatDateTime(entry.createdAt)}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        )}
      </SheetContent>
      {demand ? (
        <>
          <DemandLinkProductDialog
            demand={demand}
            open={linkOpen}
            onOpenChange={setLinkOpen}
          />
          <DemandPurchaseOrderDialog
            demand={demand}
            open={poOpen}
            onOpenChange={setPoOpen}
          />
        
          <DemandNotifyDialog
            demand={demand}
            open={notifyOpen}
            onOpenChange={setNotifyOpen}
          />
        </>
      ) : null}
    </Sheet>
  );
}

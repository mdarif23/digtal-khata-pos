import { useState } from "react";
import { History } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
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
import { EmptyState } from "@/components/common/EmptyState";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { usePermissions } from "@/hooks/usePermissions";
import { pricingKeys, usePriceHistory } from "../hooks/usePricing";
import { restorePriceApi } from "../pricing.api";
import { extractApiError } from "../components/RuleDialog";
import { toast } from "@/components/ui/toast";

/**
 * Price change history (Phase 2 endpoint, Phase 7 UI): every materialized
 * change to an effective selling price — who, when, from what, to what, at
 * which cost, and through which source. Never edited, never deleted.
 */
export function PriceHistoryPage() {
  const { hasPermission } = usePermissions();
  const canSeeCost = hasPermission("products.view_cost");
  const canRestore = hasPermission("pricing.product.manage");
  const [variantId, setVariantId] = useState("");
  const [page, setPage] = useState(1);
  const [restoring, setRestoring] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const queryClient = useQueryClient();
  const restore = useMutation({
    mutationFn: (id: number) => restorePriceApi(id, reason.trim()),
    onSuccess: () => {
      setRestoring(null);
      setReason("");
      toast.add({ type: "success", description: "The previous price was restored as a new price history entry." });
      void queryClient.invalidateQueries({ queryKey: pricingKeys.all });
    },
  });

  const historyQuery = usePriceHistory({
    ...(Number(variantId) > 0 ? { variantId: Number(variantId) } : {}),
    page,
    pageSize: 25,
  });

  const meta = historyQuery.data?.meta;
  const rows = historyQuery.data?.rows ?? [];

  return (
    <PageContainer width="wide">
      <PageHeader
        title="Price history"
        description="Review applied catalog prices, approved changes, and scheduled prices with their audit details."
      />
      <Card>
        <CardContent className="space-y-3">
          <Input
            type="number"
            min="1"
            className="w-56"
            placeholder="Filter by variant id"
            aria-label="Filter by variant id"
            value={variantId}
            onChange={(e) => {
              setVariantId(e.target.value);
              setPage(1);
            }}
          />
          {(historyQuery.isError || restore.isError) && <p role="alert" className="text-sm text-destructive">
            {extractApiError(restore.error ?? historyQuery.error, "Could not load or restore the price.")}
          </p>}
          {historyQuery.isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : (
            <div className="overflow-hidden rounded-md border">
              <Table>
                <TableHeader className="bg-muted/50">
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Variant</TableHead>
                    <TableHead className="text-right">Change</TableHead>
                    <TableHead>Source</TableHead>
                    {canSeeCost && <TableHead className="text-right">Cost at change</TableHead>}
                    <TableHead>Reason</TableHead>
                    {canRestore && <TableHead>Restore</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5 + Number(canSeeCost) + Number(canRestore)}>
                        <EmptyState
                          icon={History}
                          title="No price changes recorded yet"
                          description="Applied price changes are recorded here automatically."
                        />
                      </TableCell>
                    </TableRow>
                  ) : (
                    rows.map((row) => (
                      <TableRow key={row.id}>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {formatDateTime(row.createdAt)}
                          {row.scheduleId && <div>Effective {formatDateTime(row.effectiveAt)}</div>}
                        </TableCell>
                        <TableCell>
                          <div className="font-medium">{row.productName}</div>
                          {row.sku && <div className="text-xs text-muted-foreground">{row.sku}</div>}
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums">
                          {row.oldPrice != null ? `${formatCurrency(row.oldPrice)} → ` : ""}
                          <span className="font-semibold">{formatCurrency(row.newPrice)}</span>
                          {row.scoped && <div className="text-xs text-muted-foreground">Catalog reference and scheduled price</div>}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">{row.source}</Badge>
                          <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                            {row.actorName && <div>Changed by {row.actorName}</div>}
                            {row.approvedBy && <div>Approved by user #{row.approvedBy}</div>}
                            {row.scheduleId && <div>Schedule #{row.scheduleId}</div>}
                            {row.priceListId && <div>Price list #{row.priceListId}</div>}
                            {row.locationId && <div>Location #{row.locationId}</div>}
                            {row.channel && <div>{row.channel.replaceAll("_", " ")}</div>}
                            {row.method && <div>{row.method}</div>}
                          </div>
                        </TableCell>
                        {canSeeCost && (
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {row.costAtChange != null ? formatCurrency(row.costAtChange) : "—"}
                          </TableCell>
                        )}
                        <TableCell className="max-w-72 truncate text-xs text-muted-foreground">
                          {row.reason ?? "—"}
                        </TableCell>
                        {canRestore && <TableCell>{row.canRestore && (restoring === row.id
                          ? <form className="space-y-1" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) restore.mutate(row.id); }}>
                            <Input required aria-label="Restore reason" placeholder="Reason" value={reason} maxLength={300}
                              onChange={(e) => setReason(e.target.value)} />
                            <div className="flex gap-1"><Button size="sm" type="submit" disabled={!reason.trim() || restore.isPending}>Confirm</Button>
                              <Button size="sm" type="button" variant="ghost" onClick={() => setRestoring(null)}>Back</Button></div>
                          </form>
                          : <Button size="sm" variant="outline" onClick={() => { setRestoring(row.id); setReason(""); restore.reset(); }}>Restore prior price</Button>)}</TableCell>}
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          )}
          {meta && meta.totalPages > 1 && (
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">
                Page {meta.page} of {meta.totalPages} · {meta.total} entries
              </span>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page >= meta.totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </PageContainer>
  );
}

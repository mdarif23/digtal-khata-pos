import { useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { ArrowLeft, PackageSearch, ScanSearch } from "lucide-react";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { ReportTrendChart } from "@/features/reports/components/ReportChart";
import {
  formatCurrency,
  formatDate,
  formatNumber,
} from "@/lib/format";
import { PriceChangeBadge } from "../components/PriceChangeBadge";
import { formatPercent, formatProcurementAmount } from "../utils/priceMath";
import { useVariantPriceHistory } from "../hooks/useProcurement";
import type { PriceHistoryFilters } from "../api/procurement.api";
import { SupplierComparisonPanel } from "../components/SupplierComparisonPanel";

const PAGE_SIZE = 20;

export function VariantPriceHistoryPage() {
  const { variantId } = useParams();
  const id = Number(variantId);
  const validId = Number.isInteger(id) && id > 0 ? id : 0;

  const [page, setPage] = useState(1);
  const filters = useMemo<PriceHistoryFilters>(
    () => ({ page, limit: PAGE_SIZE }),
    [page],
  );

  const { data, isLoading, isError, error } = useVariantPriceHistory(
    validId,
    filters,
  );

  const chartData = useMemo(() => {
    const records = data?.records.data ?? [];
    // Records arrive newest-first; the trend reads chronologically.
    return records.filter((record) => record.currency === data?.summary.currency)
      .reverse()
      .map((record) => ({
        date: record.receivedOn,
        price: record.unitCost,
      }));
  }, [data]);

  const records = data?.records;
  const totalPages = Math.max(1, Math.ceil((records?.total ?? 0) / PAGE_SIZE));

  if (isError) {
    return (
      <div className="flex flex-col gap-4 p-4 md:p-6">
        <BackButton />
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"
        >
          Could not load the price history. {getErrorMessage(error)}
        </div>
      </div>
    );
  }

  return (
    <PageContainer>
      <BackButton />

      <PageHeader
        title={
          isLoading
            ? "Variant price history"
            : (data?.variant.variantName || data?.variant.productName || "Variant price history")
        }
        description={
          <span>
            {data && !isLoading ? (
              <>
                <span className="font-mono">
                  {data.variant.sku ?? "—"}
                  {data.variant.unitName ? ` · per ${data.variant.unitName}` : ""}
                </span>{" "}
              </>
            ) : null}
            Historical received purchase prices for this product variant.
            Sell price today: {formatCurrency(data?.variant.sellingPrice ?? 0)}
          </span>
        }
        actions={
          <Button
            variant="outline"
            size="sm"
            render={
              <Link to={`/procurement/price-check?variantId=${validId}`} />
            }
          >
            <ScanSearch aria-hidden className="size-4" />
            Quick Price Check
          </Button>
        }
      />

      <Card>
        <CardContent className="grid grid-cols-2 gap-3 pt-6 md:grid-cols-4 lg:grid-cols-7">
          <SummaryStat
            label="Latest price"
            value={isLoading ? null : formatProcurementAmount(data?.summary.latestPrice, data?.summary.currency)}
            highlight
          />
          <SummaryStat
            label="Previous"
            value={isLoading ? null : formatProcurementAmount(data?.summary.previousPrice, data?.summary.currency)}
          />
          <SummaryStat
            label="Change"
            value={isLoading ? null : formatPercent(data?.summary.priceChangePercent)}
            badge={
              data?.summary.priceChangePercent !== undefined && data ? (
                <PriceChangeBadge value={data.summary.priceChangePercent} />
              ) : null
            }
          />
          <SummaryStat
            label="Lowest"
            value={isLoading ? null : formatProcurementAmount(data?.summary.lowestPrice, data?.summary.currency)}
          />
          <SummaryStat
            label="Highest"
            value={isLoading ? null : formatProcurementAmount(data?.summary.highestPrice, data?.summary.currency)}
          />
          <SummaryStat
            label="Average"
            value={isLoading ? null : formatProcurementAmount(data?.summary.averagePrice, data?.summary.currency)}
          />
          <SummaryStat
            label="Purchases"
            value={
              isLoading
                ? null
                : `${formatNumber(data?.summary.purchaseCount ?? 0)} · last ${formatDate(data?.summary.lastPurchaseDate)}`
            }
          />
        </CardContent>
      </Card>

      {data && <SupplierComparisonPanel variant={{
        variantId: data.variant.variantId, productName: data.variant.variantName || data.variant.productName, sku: data.variant.sku ?? "",
      }} />}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Price trend</CardTitle>
          <CardDescription>
            Accepted unit costs for {data?.summary.currency ?? "receipts with unknown currency"}, oldest to newest on this page.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <Skeleton className="h-72 w-full" />
          ) : (
            <ReportTrendChart
              data={chartData}
              xKey="date"
              lines={[
                { key: "price", name: data?.summary.currency ? `Unit cost (${data.summary.currency})` : "Unit cost", color: "#059669", isCurrency: data?.summary.currency === "BDT" },
              ]}
              height={288}
            />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Historical prices by supplier</CardTitle>
          <CardDescription>
            Actual receipt prices per base unit, with the latest market observation alongside them.
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {isLoading ? (
            <Skeleton className="h-40 w-full" />
          ) : (data?.suppliers.length ?? 0) === 0 ? (
            <EmptyState
              icon={PackageSearch}
              title="No received purchases for this variant yet"
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Supplier</TableHead>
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
                {data?.suppliers.map((supplier) => (
                  <TableRow key={supplier.supplierId ?? "none"}>
                    <TableCell className="font-medium">
                      <div className="flex items-center gap-2">
                        {supplier.supplierName ?? "Unknown supplier"}
                      </div>
                    </TableCell>
                    <TableCell className="text-right font-medium tabular-nums">
                      {formatProcurementAmount(supplier.latestPrice, supplier.currency)}
                    </TableCell>
                    <TableCell className="text-right text-muted-foreground tabular-nums">
                      {supplier.latestQuotation !== null ? (
                        <div className="flex flex-col">
                          <span>{formatCurrency(supplier.latestQuotation)}</span>
                          <span className="text-xs text-muted-foreground">
                            quoted {formatDate(supplier.lastObservationDate)}
                          </span>
                        </div>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right text-muted-foreground tabular-nums">
                      {formatProcurementAmount(supplier.previousPrice, supplier.currency)}
                    </TableCell>
                    <TableCell className="text-center">
                      <PriceChangeBadge value={supplier.priceChangePercent} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatProcurementAmount(supplier.lowestPrice, supplier.currency)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatProcurementAmount(supplier.highestPrice, supplier.currency)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatProcurementAmount(supplier.averagePrice, supplier.currency)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(supplier.purchaseCount)}
                    </TableCell>
                    <TableCell>{formatDate(supplier.lastPurchaseDate)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            Market quotations
            <Badge variant="secondary">Quotation</Badge>
          </CardTitle>
          <CardDescription>
            Manually observed prices from price checks — never actual
            purchases. Packaged quotes are normalized per unit for
            comparison.
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {isLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : (data?.observations.data.length ?? 0) === 0 ? (
            <EmptyState
              icon={ScanSearch}
              title="No quotations recorded for this variant"
              description="Use Quick Price Check after your next market visit."
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Supplier</TableHead>
                  <TableHead className="text-right">Quoted</TableHead>
                  <TableHead className="text-right">Per unit</TableHead>
                  <TableHead>Notes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data?.observations.data.map((observation) => (
                  <TableRow key={observation.id}>
                    <TableCell>{formatDate(observation.observationDate)}</TableCell>
                    <TableCell>{observation.supplierName ?? "—"}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex flex-col">
                        <span>{formatCurrency(observation.quotedPrice)}</span>
                        {observation.packageQuantity !== null ? (
                          <span className="text-xs text-muted-foreground">
                            for {observation.packageQuantity}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      {observation.unitPrice !== null
                        ? formatCurrency(observation.unitPrice)
                        : <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className="max-w-48 truncate text-sm text-muted-foreground">
                      {observation.notes ?? "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Purchase records</CardTitle>
          <CardDescription>
            Accepted receipt events and earlier purchases with recorded batch costs.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="overflow-x-auto">
            {isLoading ? (
              <Skeleton className="h-40 w-full" />
            ) : (records?.data.length ?? 0) === 0 ? (
              <EmptyState
                icon={PackageSearch}
                title="No received purchases for this variant yet"
              />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>PO number</TableHead>
                    <TableHead>Received on</TableHead>
                    <TableHead>Supplier</TableHead>
                    <TableHead className="text-right">Actual unit cost</TableHead>
                    <TableHead className="text-right">Agreed PO price</TableHead>
                    <TableHead className="text-right">Ordered</TableHead>
                    <TableHead className="text-right">Received</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {records?.data.map((record) => (
                    <TableRow key={record.eventId}>
                      <TableCell className="font-mono text-xs">
                        {record.purchaseOrderNumber}
                      </TableCell>
                      <TableCell>
                        {record.receivedOn}
                        {record.source === "legacy_batch" && <p className="text-xs text-muted-foreground">Legacy batch</p>}
                      </TableCell>
                      <TableCell>{record.supplierName ?? "—"}</TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {formatProcurementAmount(record.unitCost, record.currency)}
                        {record.currency === null && <p className="text-xs text-muted-foreground">Unknown currency</p>}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{formatProcurementAmount(record.agreedUnitCost, record.agreedCurrency)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNumber(record.quantity)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNumber(record.receivedQuantity)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1 || isLoading}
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
              disabled={page >= totalPages || isLoading}
              onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
            >
              Next
            </Button>
          </div>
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
      render={<Link to="/procurement/prices" />}
    >
      <ArrowLeft aria-hidden className="size-4" />
      Back to Product Price Monitoring
    </Button>
  );
}

function SummaryStat({
  label,
  value,
  highlight,
  badge,
}: {
  label: string;
  value: string | null;
  highlight?: boolean | undefined;
  badge?: ReactNode;
}) {
  return (
    <div
      className={`flex flex-col gap-1 rounded-lg border p-3 ${
        highlight ? "border-success/30 bg-success/5" : ""
      }`}
    >
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-sm font-semibold tabular-nums">{value ?? "—"}</span>
      {badge}
    </div>
  );
}

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, Download, PackageSearch, Search } from "lucide-react";
import { Link } from "react-router";
import { EmptyState } from "@/components/common/EmptyState";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatNumber } from "@/lib/format";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { downloadHealthExport, movementStatuses, type StockFilters, type StockPage } from "./inventoryHealth.api";
import { healthMoney, healthQuantity, healthTimestamp, movementPresentation } from "./inventoryHealth.presentation";

export const filterSelectClass = "h-9 max-w-full rounded-md border border-input bg-background px-2.5 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50";

interface Props {
  data: StockPage;
  filters: StockFilters;
  pending: boolean;
  detailLink: (variantId: number, locationId: number) => string;
  updateFilters: (values: Record<string, string | null>) => void;
  clearFilters: () => void;
}

export function StockWorklist({ data, filters, pending, detailLink, updateFilters, clearFilters }: Props) {
  const download = useRef<AbortController | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  useEffect(() => () => download.current?.abort(), []);

  const { total, page, limit, rows } = data;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const hasFilters = Boolean(filters.search || filters.classification || filters.risk || filters.categoryId || filters.brandId);
  const colCount = data.canViewCost ? 6 : 5;
  const change = (key: string, value: string) => updateFilters({ [key]: value || null, page: null });
  const sortValue = `${filters.sort}:${filters.direction}`;

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    change("search", String(new FormData(event.currentTarget).get("search") ?? "").trim());
  }

  async function exportSheet() {
    const request = new AbortController();
    download.current = request;
    setExporting(true);
    setExportError("");
    try {
      await downloadHealthExport(filters, request.signal);
    } catch (error) {
      if (!request.signal.aborted) setExportError(getErrorMessage(error));
    } finally {
      if (!request.signal.aborted) setExporting(false);
    }
  }

  return <Card className="gap-0 py-0">
    <div className="space-y-3 border-b p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <form onSubmit={search} className="flex w-full max-w-md gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input key={filters.search ?? ""} name="search" type="search" aria-label="Search stock"
              placeholder="Product, variant, SKU or barcode" className="pl-8"
              defaultValue={filters.search ?? ""} maxLength={100} />
          </div>
          <Button type="submit" variant="outline">Search</Button>
        </form>
        <Button type="button" variant="outline" onClick={() => void exportSheet()} disabled={pending || exporting || total === 0}>
          <Download aria-hidden="true" /> {exporting ? "Exporting…" : "Export CSV"}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Movement status" className={filterSelectClass} value={filters.classification ?? ""}
          onChange={(event) => change("classification", event.target.value)}>
          <option value="">All statuses</option>
          {movementStatuses.map((status) => <option key={status} value={status}>{movementPresentation[status].label}</option>)}
        </select>
        <select aria-label="Category" className={filterSelectClass} value={filters.categoryId ?? ""}
          onChange={(event) => change("categoryId", event.target.value)}>
          <option value="">All categories</option>
          {filters.categoryId && !data.categories.some(({ id }) => id === filters.categoryId) &&
            <option value={filters.categoryId}>Selected category</option>}
          {data.categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select aria-label="Brand" className={filterSelectClass} value={filters.brandId ?? ""}
          onChange={(event) => change("brandId", event.target.value)}>
          <option value="">All brands</option>
          {filters.brandId && !data.brands.some(({ id }) => id === filters.brandId) &&
            <option value={filters.brandId}>Selected brand</option>}
          {data.brands.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select aria-label="Risk flag" className={filterSelectClass} value={filters.risk ?? ""}
          onChange={(event) => change("risk", event.target.value)}>
          <option value="">All risk flags</option>
          <option value="reserved">Reserved stock</option>
          <option value="expired">Expired stock</option>
          <option value="data_quality">Data quality issues</option>
        </select>
        <select aria-label="Sort stock" className={filterSelectClass} value={sortValue}
          onChange={(event) => {
            const [sort, direction] = event.target.value.split(":");
            updateFilters({ sort: sort ?? null, direction: direction ?? null, page: null });
          }}>
          <option value="name:asc">Name, A–Z</option>
          <option value="name:desc">Name, Z–A</option>
          <option value="available:desc">Most available</option>
          <option value="available:asc">Least available</option>
          <option value="lastSale:asc">Oldest last sale</option>
          <option value="lastSale:desc">Newest last sale</option>
          {data.canViewCost && <option value="cost:desc">Highest known cost</option>}
          {data.canViewCost && <option value="cost:asc">Lowest known cost</option>}
        </select>
        {hasFilters && <Button variant="ghost" size="sm" onClick={clearFilters}>Clear filters</Button>}
      </div>
      {exportError && <p role="alert" className="text-sm text-destructive">{exportError}</p>}
    </div>
    <CardContent className="px-0">
      <Table aria-label="Inventory stock health" scrollLabel="Scrollable stock worklist" aria-busy={pending}>
        <TableHeader>
          <TableRow className="bg-muted/45">
            <TableHead className="pl-4">Variant</TableHead>
            <TableHead>Location</TableHead>
            <TableHead>Movement</TableHead>
            <TableHead className="text-right">Available</TableHead>
            <TableHead>Last sale</TableHead>
            {data.canViewCost && <TableHead className="pr-4 text-right">Known stock cost</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {!pending && rows.map((row) => (
            <TableRow key={`${row.variantId}-${row.locationId}`}>
              <TableCell className="min-w-44 pl-4">
                <Link to={detailLink(row.variantId, row.locationId)} aria-label={`${row.variantName} at ${row.locationName}`}
                  className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                  {row.variantName}<ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
                </Link>
                <div className="text-xs text-muted-foreground">{row.sku}{row.categoryName && ` · ${row.categoryName}`}</div>
              </TableCell>
              <TableCell>{row.locationName}</TableCell>
              <TableCell>
                <StatusBadge tone={movementPresentation[row.classification].tone}>{movementPresentation[row.classification].label}</StatusBadge>
                {row.dataIssue && <span className="mt-1 block text-xs text-muted-foreground">Check data</span>}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {healthQuantity(row.available, row.unitLabel)}
                <span className="block text-xs text-muted-foreground">On hand {healthQuantity(row.onHand)}</span>
              </TableCell>
              <TableCell>{row.daysSinceLastSale === null ? "No retained sale" : `${row.daysSinceLastSale} days ago`}</TableCell>
              {data.canViewCost && <TableCell className="pr-4 text-right tabular-nums">
                {healthMoney(row.stockCost, data.currency)}
                {row.classification === "dead_stock" && <span className="block text-xs text-muted-foreground">
                  {healthMoney(row.deadStockCapital, data.currency)} tied up
                </span>}
              </TableCell>}
            </TableRow>
          ))}
          {pending && <TableRow><TableCell colSpan={colCount} className="p-4"><Skeleton className="h-32" /></TableCell></TableRow>}
          {!pending && rows.length === 0 && <TableRow><TableCell colSpan={colCount} className="p-4 whitespace-normal">
            <EmptyState icon={PackageSearch} title={total > 0 ? "This page is empty" : "No matching stock"}
              description={total > 0 ? "Return to the first page to see the remaining results." : "Try a different search, filter, or location."}
              action={total > 0 ? <Button variant="outline" onClick={() => updateFilters({ page: null })}>First page</Button>
                : hasFilters ? <Button variant="outline" onClick={clearFilters}>Clear filters</Button> : undefined} />
          </TableCell></TableRow>}
        </TableBody>
      </Table>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t p-4 text-sm text-muted-foreground">
        <div>
          <span aria-live="polite">{pending ? "Loading records…" : rows.length > 0 ? `${formatNumber((page - 1) * limit + 1)}–${formatNumber((page - 1) * limit + rows.length)} of ${formatNumber(total)} records` : `${formatNumber(total)} records`}</span>
          {!pending && <p className="mt-1 text-xs">As of {healthTimestamp(data.asOf, data.timezone)}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Rows per page" className={filterSelectClass} value={limit}
            onChange={(event) => updateFilters({ limit: event.target.value, page: null })}>
            {[25, 50, 100].map((size) => <option key={size} value={size}>{size} per page</option>)}
          </select>
          <Button aria-label="Previous page" variant="outline" size="icon" disabled={pending || page <= 1}
            onClick={() => updateFilters({ page: String(page - 1) })}><ChevronLeft aria-hidden="true" /></Button>
          <Button aria-label="Next page" variant="outline" size="icon" disabled={pending || page >= pageCount}
            onClick={() => updateFilters({ page: String(page + 1) })}><ChevronRight aria-hidden="true" /></Button>
        </div>
      </div>
    </CardContent>
  </Card>;
}

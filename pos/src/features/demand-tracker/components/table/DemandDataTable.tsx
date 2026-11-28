import {
  useTable,
  type ColumnDef,
  type RowData,
} from "@tanstack/react-table";
import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/EmptyState";
import { formatNumber } from "@/lib/format";
import { demandTableFeatures, type DemandTableFeatures } from "./demand-table-features";

interface DemandDataTableProps<TData extends RowData> {
  columns: ColumnDef<DemandTableFeatures, TData>[];
  data: TData[];
  loading?: boolean | undefined;
  error?: string | null | undefined;
  emptyMessage?: string | undefined;
  /** Server-side pagination — the table renders exactly one page. */
  page?: number | undefined;
  pageSize?: number | undefined;
  total?: number | undefined;
  onPageChange?: ((page: number) => void) | undefined;
  onPageSizeChange?: ((pageSize: number) => void) | undefined;
  onRetry?: (() => void) | undefined;
  onRowClick?: ((row: TData) => void) | undefined;
}

const SKELETON_ROWS = 6;
const PAGE_SIZES = [10, 20, 25, 50];

/**
 * Server-paginated data table for the demand tracker (TanStack Table v9).
 * Sorting/filtering happens on the backend — the table renders exactly the
 * rows the current query returned. Rows open the details drawer.
 */
export function DemandDataTable<TData extends RowData>({
  columns,
  data,
  loading = false,
  error = null,
  emptyMessage = "No records found.",
  page = 1,
  pageSize = 20,
  total = 0,
  onPageChange,
  onPageSizeChange,
  onRetry,
  onRowClick,
}: DemandDataTableProps<TData>) {
  const table = useTable({
    features: demandTableFeatures,
    data,
    columns,
  });

  const totalPages = pageSize > 0 ? Math.max(Math.ceil(total / pageSize), 1) : 1;

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-xs">
        <Table className="min-w-[860px]">
          <TableHeader>
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow
                key={headerGroup.id}
                className="border-b border-border bg-muted/50 hover:bg-muted/50"
              >
                {headerGroup.headers.map((header) => (
                  <TableHead
                    key={header.id}
                    className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
                  >
                    {header.isPlaceholder ? null : (
                      <table.FlexRender header={header} />
                    )}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {loading ? (
              Array.from({ length: SKELETON_ROWS }).map((_, rowIndex) => (
                <TableRow key={`skeleton-${rowIndex}`} className="border-b border-border">
                  {columns.map((_, cellIndex) => (
                    <TableCell key={`skeleton-${rowIndex}-${cellIndex}`}>
                      <div className="h-4 animate-pulse rounded bg-muted" />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : error ? (
              <TableRow className="border-b border-border">
                <TableCell colSpan={columns.length} className="p-6 text-center">
                  <p className="text-sm text-destructive">{error}</p>
                  {onRetry ? (
                    <Button variant="outline" size="sm" className="mt-2" onClick={onRetry}>
                      Try again
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ) : data.length === 0 ? (
              <TableRow className="border-b border-border">
                <TableCell colSpan={columns.length} className="p-0">
                  <EmptyState title={emptyMessage} className="border-0 bg-transparent py-8" />
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row) => (
                <TableRow
                  key={row.id}
                  className={`border-b border-border last:border-b-0 ${
                    onRowClick ? "cursor-pointer hover:bg-muted/40" : ""
                  }`}
                  onClick={onRowClick ? () => onRowClick(row.original) : undefined}
                >
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      <table.FlexRender cell={cell} />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>
            {formatNumber(total)} records · page {formatNumber(page)} of{" "}
            {formatNumber(totalPages)}
          </span>
          <select
            aria-label="Rows per page"
            value={pageSize}
            onChange={(event) => onPageSizeChange?.(Number(event.target.value))}
            className="rounded-md border border-border bg-background px-2 py-1 text-xs"
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size} / page
              </option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="icon"
            aria-label="Previous page"
            disabled={page <= 1}
            onClick={() => onPageChange?.(page - 1)}
          >
            <ChevronLeft className="size-4" aria-hidden="true" />
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label="Next page"
            disabled={page >= totalPages}
            onClick={() => onPageChange?.(page + 1)}
          >
            <ChevronRight className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  );
}

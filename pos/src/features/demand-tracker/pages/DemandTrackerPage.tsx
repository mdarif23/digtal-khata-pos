import { useEffect, useMemo, useState } from "react";
import { createColumnHelper } from "@tanstack/react-table";
import { Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { SearchInput } from "@/components/common/SearchInput";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDate } from "@/lib/format";
import {
  useDemandDashboard,
  useDebouncedValue,
  useDemandsQuery,
} from "../hooks/useDemand.js";
import { DemandDataTable } from "../components/table/DemandDataTable.js";
import { DemandLevelBadge, DemandStatusBadge, TrendBadge } from "../components/DemandBadges.js";
import { DemandDetailsDrawer } from "../components/DemandDetailsDrawer.js";
import { DemandMergeDialog } from "../components/DemandMergeDialog.js";
import { DemandSettingsDialog } from "../components/DemandSettingsDialog.js";
import { DemandAnalyticsTab } from "../components/DemandAnalyticsTab.js";
import {
  AVAILABILITY_OPTIONS,
  DEMAND_LEVEL_OPTIONS,
  DEMAND_SORT_OPTIONS,
  DEMAND_STATUS_OPTIONS,
} from "../lib/demand-format.js";
import type { DemandListRow } from "../types/demand.types.js";
import type { DemandTableFeatures } from "../components/table/demand-table-features";

const columnHelper = createColumnHelper<DemandTableFeatures, DemandListRow>();

const DEFAULT_PAGE_SIZE = 20;

/**
 * Product Demand Tracker (Phase 2): what customers ask for that the shop
 * does not have. Stat cards summarize opportunity; the table is fully
 * server-paginated/filtered; a row opens the details drawer. Levels are
 * computed from configurable thresholds — never stored counts.
 */
export function DemandTrackerPage() {
  const [status, setStatus] = useState("all");
  const [level, setLevel] = useState("all");
  const [availability, setAvailability] = useState("all");
  const [sortBy, setSortBy] = useState<"last_requested" | "request_count" | "quantity">(
    "request_count",
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [selected, setSelected] = useState<DemandListRow | null>(null);
  const [mergeSource, setMergeSource] = useState<DemandListRow | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tab, setTab] = useState<"dashboard" | "analytics">("dashboard");

  const { hasPermission } = usePermissions();
  const debouncedSearch = useDebouncedValue(search.trim());
  const dashboard = useDemandDashboard();

  const filters = useMemo(
    () => ({
      status,
      level,
      availability,
      sortBy,
      ...(debouncedSearch && { search: debouncedSearch }),
      page,
      pageSize,
    }),
    [status, level, availability, sortBy, debouncedSearch, page, pageSize],
  );

  const query = useDemandsQuery(filters);

  useEffect(() => {
    if (query.isError) {
      toast.add({
        type: "error",
        title: "Could not load demands",
        description: getErrorMessage(query.error),
      });
    }
  }, [query.isError, query.error]);

  useEffect(() => {
    if (dashboard.isError) {
      toast.add({
        type: "error",
        title: "Could not load demand statistics",
        description: getErrorMessage(dashboard.error),
      });
    }
  }, [dashboard.isError, dashboard.error]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, status, level, availability, sortBy, pageSize]);

  const columns = useMemo(
    () =>
      columnHelper.columns([
        columnHelper.display({
          id: "product",
          header: "Requested product",
          cell: ({ row }) => (
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">
                {row.original.name}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {[
                  row.original.brandName,
                  row.original.modelSpec,
                  row.original.categoryName,
                ]
                  .filter(Boolean)
                  .join(" · ") || "No brand/model"}
              </p>
            </div>
          ),
        }),
        columnHelper.accessor("requestCount", {
          id: "requests",
          header: "Requests",
          cell: ({ row }) => (
            <div className="tabular-nums">
              <span className="font-semibold">{row.original.requestCount}</span>
              <span className="ml-2 text-xs text-muted-foreground">
                {row.original.uniqueCustomerCount} cust
                {row.original.anonymousRequestCount > 0
                  ? ` +${row.original.anonymousRequestCount} anon`
                  : ""}
              </span>
            </div>
          ),
        }),
        columnHelper.accessor("totalRequestedQuantity", {
          id: "quantity",
          header: "Units asked",
          cell: ({ row }) => (
            <span className="tabular-nums">
              {row.original.totalRequestedQuantity}
            </span>
          ),
        }),
        columnHelper.accessor("level", {
          id: "level",
          header: "Level",
          cell: ({ row }) => <DemandLevelBadge level={row.original.level} />,
        }),
        columnHelper.accessor("trend", {
          id: "trend",
          header: "Trend",
          cell: ({ row }) => <TrendBadge trend={row.original.trend} />,
        }),
        columnHelper.accessor("status", {
          id: "status",
          header: "Workflow",
          cell: ({ row }) => <DemandStatusBadge status={row.original.status} />,
        }),
        columnHelper.accessor("locationsCount", {
          id: "locations",
          header: "Locations",
          cell: ({ row }) => (
            <span className="tabular-nums text-sm">
              {row.original.locationsCount}
            </span>
          ),
        }),
        columnHelper.display({
          id: "window",
          header: "First → last",
          cell: ({ row }) => (
            <div className="text-xs whitespace-nowrap text-muted-foreground">
              <p>{formatDate(row.original.firstRequestedAt)}</p>
              <p>→ {formatDate(row.original.lastRequestedAt)}</p>
            </div>
          ),
        }),
        columnHelper.display({
          id: "budget",
          header: "Max budget",
          cell: ({ row }) =>
            row.original.estimatedBudgetMax !== null ? (
              <span className="tabular-nums text-sm">
                {formatCurrency(row.original.estimatedBudgetMax)}
              </span>
            ) : (
              <span className="text-muted-foreground">—</span>
            ),
        }),
      ]),
    [],
  );

  const stats = dashboard.data;

  const statCards: { label: string; value: number; hint?: string }[] = [
    { label: "Total customer requests", value: stats?.totalRequests ?? 0 },
    { label: "Requested products", value: stats?.totalDemands ?? 0 },
    { label: "Unique customers", value: stats?.uniqueCustomers ?? 0 },
    {
      label: "High demand",
      value: stats?.highDemand ?? 0,
      hint: "at or above your High threshold",
    },
    {
      label: "Awaiting review",
      value: stats?.awaitingReview ?? 0,
      hint: "new + under review",
    },
    {
      label: "Approved",
      value: stats?.approved ?? 0,
      hint: "not yet ordered",
    },
    { label: "Ordered", value: stats?.ordered ?? 0, hint: "awaiting goods" },
    {
      label: "Available",
      value: stats?.available ?? 0,
      hint: "received into inventory",
    },
  ];

  return (
    <PageContainer>
      <PageHeader
        title="Product Demand Tracker"
        description="What customers ask for that the shop doesn't have — turn repeated requests into stocking decisions."
        actions={
          hasPermission("demand.settings.manage") ? (
            <Button size="sm" variant="outline" onClick={() => setSettingsOpen(true)}>
              <Settings2 aria-hidden="true" />
              Settings
            </Button>
          ) : null
        }
      />

      {/* Dashboard | Analytics tabs (Phase 5) */}
      <div className="flex gap-1.5" role="tablist" aria-label="Demand tracker views">
        {(
          [
            { value: "dashboard", label: "Dashboard" },
            { value: "analytics", label: "Analytics" },
          ] as const
        ).map((entry) => {
          const active = tab === entry.value;
          return (
            <button
              key={entry.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(entry.value)}
              className={`inline-flex items-center rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                active
                  ? "bg-primary text-primary-foreground shadow-xs"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              {entry.label}
            </button>
          );
        })}
      </div>

      {tab === "analytics" ? (
        <DemandAnalyticsTab />
      ) : (
      <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {statCards.map((card) => (
          <Card key={card.label}>
            <CardContent className="px-4 py-3">
              <p className="text-xs text-muted-foreground">{card.label}</p>
              <p className="text-2xl font-semibold tabular-nums">{card.value}</p>
              {card.hint ? (
                <p className="text-xs text-muted-foreground">{card.hint}</p>
              ) : null}
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardContent className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="Search requested product…"
            ariaLabel="Search demands"
            className="lg:max-w-xs"
          />
          <Select value={status} onValueChange={(value) => setStatus(value ?? "all")}>
            <SelectTrigger className="lg:w-44" aria-label="Filter by workflow status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DEMAND_STATUS_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={level} onValueChange={(value) => setLevel(value ?? "all")}>
            <SelectTrigger className="lg:w-40" aria-label="Filter by demand level">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DEMAND_LEVEL_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={availability}
            onValueChange={(value) => setAvailability(value ?? "all")}
          >
            <SelectTrigger className="lg:w-44" aria-label="Filter by availability">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AVAILABILITY_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={sortBy}
            onValueChange={(value) =>
              setSortBy(
                (value as "last_requested" | "request_count" | "quantity") ??
                  "request_count",
              )
            }
          >
            <SelectTrigger className="lg:w-40" aria-label="Sort demands">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DEMAND_SORT_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardContent>
      </Card>

      <DemandDataTable
        columns={columns}
        data={query.data?.data ?? []}
        loading={query.isPending}
        error={query.isError ? getErrorMessage(query.error) : null}
        onRetry={query.refetch}
        emptyMessage="No demands yet — record customer requests from the POS with F9."
        page={page}
        pageSize={pageSize}
        total={query.data?.meta.total ?? 0}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
        onRowClick={(row) => setSelected(row)}
      />
      </>
      )}

      <DemandDetailsDrawer
        demand={selected}
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
        onMerge={(demand) => {
          setSelected(null);
          setMergeSource(demand);
        }}
      />
      <DemandMergeDialog
        source={mergeSource}
        open={mergeSource !== null}
        onOpenChange={(open) => {
          if (!open) setMergeSource(null);
        }}
      />
      <DemandSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </PageContainer>
  );
}

import { lazy, Suspense } from "react";
import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bell, ChartNoAxesColumnIncreasing, ChartNoAxesCombined, CircleAlert, ClipboardList, LayoutGrid, ListFilter, RefreshCw } from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { getHealthSummary, getStockWorklist, getVariantHealth, movementStatuses, type MovementStatus, type StockFilters } from "./inventoryHealth.api";
import { HealthOverview } from "./HealthOverview";
import { StockWorklist, filterSelectClass } from "./StockWorklist";
import { VariantHealthDetail } from "./VariantHealthDetail";
import { InventoryInsights } from "./InventoryInsights";
import { insightViews, type AbcBasis, type InsightFilters } from "./inventoryInsights.api";
import { InventoryActionCenter } from "./InventoryActionCenter";
import { InventoryAlertPanel } from "./InventoryAlertPanel";
import { InventoryReconciliationPanel } from "./InventoryReconciliationPanel";
import { StockBalancing } from "./StockBalancing";
import { ClearanceSimulator } from "./ClearanceSimulator";
import { actionStatusFilters, actionTypes, type ActionFilters } from "./inventoryActions.api";

const InventoryTrendPanel = lazy(() => import("./InventoryTrendPanel").then(({ InventoryTrendPanel }) => ({ default: InventoryTrendPanel })));

const root = "/inventory-health";
const risks = ["reserved", "expired", "data_quality"] as const;
const sorts = ["name", "available", "lastSale", "cost"] as const;
const actionQueryKeys = ["inventory-health-actions", "inventory-health-action-detail", "inventory-health-clearance-variant"];

function choice<T extends string>(values: readonly T[], value: string | null) {
  return values.find((candidate) => candidate === value);
}

function id(value: string | null | undefined) {
  if (!value || !/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) return undefined;
  return Number(value);
}

function href(path: string, params: URLSearchParams) {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export default function InventoryHealthPage() {
  const { variantId: rawVariantId } = useParams();
  const variantId = id(rawVariantId);
  const [params, setParams] = useSearchParams();
  const isDetail = rawVariantId !== undefined;
  const requestedTab = choice(["stock", "insights", "actions", "balance", "alerts", "trends", "overview"] as const, params.get("view")) ?? "overview";
  const requestedLocation = id(params.get("locationId")) ?? "all";
  const detailLocation = id(params.get("branch")) ?? requestedLocation;
  const businessId = useSessionStore((state) => state.businessId);
  const sessionVersion = useSessionStore((state) => state.version);
  const userId = useSessionStore((state) => state.user?.id);
  const locations = useSessionStore((state) => state.locations);
  const permissions = useSessionStore((state) => state.permissions);
  const owner = permissions.includes("*");
  const canConfigureAlerts = owner || permissions.includes("settings.edit");
  const canTransfer = permissions.includes("*") || permissions.includes("inventory.transfer");
  const canManagePromotions = permissions.includes("*") ||
    (permissions.includes("promotions.view") && permissions.includes("promotions.manage"));
  const currentTab = requestedTab === "balance" && !canTransfer ? "overview" : requestedTab;
  const canViewCost = permissions.includes("*") || permissions.includes("products.view_cost");
  const canViewSales = permissions.includes("*") || permissions.includes("reports.sales.view");
  const canViewProfit = permissions.includes("*") || permissions.includes("finance.profit.view");
  const canViewSupplier = permissions.includes("*") || permissions.includes("purchases.view");
  const bases: AbcBasis[] = [
    ...(canViewSales ? ["revenue" as const] : []),
    ...(canViewCost && canViewProfit ? ["gross_profit" as const, "cogs" as const] : []),
  ];
  const scopeKey = `${businessId}:${userId}:${sessionVersion}:${requestedLocation}:${canViewCost}:${canViewSupplier}`;
  const page = id(params.get("page")) ?? 1;
  const actionType = choice(actionTypes, params.get("actionType"));
  const action = params.get("recommendation");
  const simulationVariant = id(params.get("simulate"));
  const simulationLocation = id(params.get("branch"));
  const actionFilters: ActionFilters = {
    locationId: requestedLocation, status: choice(actionStatusFilters, params.get("actionStatus")) ?? "active", page,
    ...(actionType && (actionType !== "supplier_return" || canViewSupplier) ? { type: actionType } : {}),
  };
  const requestedLimit = id(params.get("limit")) ?? 25;
  const limit = [25, 50, 100].includes(requestedLimit) ? requestedLimit : 25;
  const search = params.get("search")?.trim().slice(0, 100);
  const classification = choice(movementStatuses, params.get("classification"));
  const categoryId = id(params.get("categoryId"));
  const brandId = id(params.get("brandId"));
  const risk = choice(risks, params.get("risk"));
  const sort = choice(sorts, params.get("sort"));
  const filters: StockFilters = {
    locationId: requestedLocation,
    sort: sort === "cost" && !canViewCost ? "name" : sort ?? "name",
    direction: params.get("direction") === "desc" ? "desc" : "asc",
    ...(search ? { search } : {}),
    ...(classification ? { classification } : {}),
    ...(categoryId ? { categoryId } : {}),
    ...(brandId ? { brandId } : {}),
    ...(risk ? { risk } : {}),
  };
  const bounded = (key: string, min: number, max: number, fallback: number) => {
    const raw = id(params.get(key));
    return raw !== undefined && raw >= min && raw <= max ? raw : fallback;
  };
  const annualTarget = bounded("annualTurns", 1, 100, 0);
  const expiryDays = id(params.get("expiryDays"));
  const abcA = bounded("abcA", 1, 98, 80);
  const abcB = bounded("abcB", 2, 99, 95);
  const ageBreaks = params.get("ageBreaks");
  const insightFilters: InsightFilters = {
    view: choice(insightViews, params.get("insight")) ?? "score", locationId: requestedLocation,
    ...(categoryId ? { categoryId } : {}),
    ...(annualTarget ? { annualTurns: annualTarget } : {}),
    ...(ageBreaks ? { ageBreaks: ageBreaks.slice(0, 50) } : {}),
    coverageDays: bounded("coverageDays", 1, 365, 30),
    expiryDays: expiryDays && [7, 15, 30, 60].includes(expiryDays) ? expiryDays : 30,
    urgencyWeight: [15, 30, 50].includes(Number(params.get("urgencyWeight"))) ? Number(params.get("urgencyWeight")) : 30,
    periodDays: bounded("periodDays", 7, 365, 30),
    abcBasis: choice(bases, params.get("abcBasis")) ?? bases[0] ?? "revenue",
    abcLevel: params.get("abcLevel") === "product" ? "product" : "variant",
    abcA: abcA < abcB ? abcA : 80, abcB: abcA < abcB ? abcB : 95, page,
  };
  const queryClient = useQueryClient();
  const insightFetching = useIsFetching({ queryKey: ["inventory-health-insights", scopeKey] }) > 0;
  const actionQueries = { predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    actionQueryKeys.includes(String(queryKey[0])) && queryKey[1] === scopeKey };
  const actionsFetching = useIsFetching(actionQueries) > 0;

  const overview = useQuery({
    queryKey: ["inventory-health-overview", scopeKey],
    queryFn: ({ signal }) => getHealthSummary(requestedLocation, signal),
    enabled: Boolean(businessId) && !isDetail && currentTab === "overview",
    retry: false,
  });
  const worklist = useQuery({
    queryKey: ["inventory-health-worklist", scopeKey, filters, page, limit],
    queryFn: ({ signal }) => getStockWorklist(filters, page, limit, signal),
    enabled: Boolean(businessId) && !isDetail && currentTab === "stock",
    placeholderData: (previous, query) => query?.queryKey[1] === scopeKey ? previous : undefined,
    retry: false,
  });
  const detail = useQuery({
    queryKey: ["inventory-health-variant", scopeKey, variantId, detailLocation],
    queryFn: ({ signal }) => getVariantHealth(variantId!, detailLocation, signal),
    enabled: Boolean(businessId && variantId) && isDetail,
    retry: false,
  });
  const active = isDetail ? detail : currentTab === "stock" ? worklist : overview;

  function changeParameters(values: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    setParams(next);
  }

  function clearFilters() {
    changeParameters({ search: null, classification: null, categoryId: null, brandId: null, risk: null, page: null });
  }

  function toStock(status?: MovementStatus, dataQuality = false) {
    const next = new URLSearchParams({ view: "stock" });
    if (requestedLocation !== "all") next.set("locationId", String(requestedLocation));
    if (status) next.set("classification", status);
    if (dataQuality) next.set("risk", "data_quality");
    return href(root, next);
  }

  function toDetail(variant: number, location?: number) {
    const next = new URLSearchParams(params);
    next.set("view", currentTab);
    if (location !== undefined) next.set("branch", String(location));
    else next.delete("branch");
    return href(`${root}/variants/${variant}`, next);
  }

  function toSimulation(variant: number, location: number) {
    const next = new URLSearchParams(params);
    if (isDetail) next.set("returnToVariant", currentTab);
    else next.delete("returnToVariant");
    next.set("view", "actions");
    next.set("simulate", String(variant));
    next.set("branch", String(location));
    return href(root, next);
  }

  function toRecommendation(key: string) {
    const next = new URLSearchParams(params);
    next.set("view", "actions");
    next.set("recommendation", key);
    return href(root, next);
  }

  const backParams = new URLSearchParams(params);
  backParams.delete("branch");
  const backToAlerts = params.get("view") === "alerts";
  const backToInsights = params.get("view") === "insights";
  const backToActions = params.get("view") === "actions";
  backParams.set("view", backToActions ? "actions" : backToAlerts ? "alerts" : backToInsights ? "insights" : "stock");
  const overviewParams = new URLSearchParams();
  if (requestedLocation !== "all") overviewParams.set("locationId", String(requestedLocation));
  const insightsParams = new URLSearchParams(overviewParams);
  insightsParams.set("view", "insights");
  const showingInsights = !isDetail && currentTab === "insights";
  const showingActions = !isDetail && currentTab === "actions";
  const showingBalance = !isDetail && currentTab === "balance";
  const showingAlerts = !isDetail && currentTab === "alerts";
  const showingTrends = !isDetail && currentTab === "trends";
  const monitorQueries = ["inventory-health-monitor", scopeKey];
  const monitorFetching = useIsFetching({ queryKey: monitorQueries }) > 0;
  const alertsParams = new URLSearchParams(overviewParams);
  alertsParams.set("view", "alerts");
  const trendsParams = new URLSearchParams(overviewParams);
  trendsParams.set("view", "trends");
  const balanceParams = new URLSearchParams(overviewParams);
  balanceParams.set("view", "balance");
  const balanceQueryKey = ["inventory-health-stock-balancing", scopeKey];
  const balanceFetching = useIsFetching({ queryKey: balanceQueryKey }) > 0;
  const actionsParams = new URLSearchParams(overviewParams);
  actionsParams.set("view", "actions");
  const listParams = new URLSearchParams(params);
  listParams.delete("simulate");
  listParams.delete("branch");
  listParams.delete("returnToVariant");
  const returnToVariant = choice(["overview", "stock", "insights", "actions", "alerts"] as const, params.get("returnToVariant"));
  const simulationBackParams = new URLSearchParams(listParams);
  if (returnToVariant) {
    simulationBackParams.set("view", returnToVariant);
    if (simulationLocation) simulationBackParams.set("branch", String(simulationLocation));
  }
  const fromSimulation = href(returnToVariant ? `${root}/variants/${simulationVariant}` : root, simulationBackParams);
  listParams.delete("recommendation");
  const toActionList = href(root, listParams);

  function refresh() {
    if (showingAlerts || showingTrends) return void queryClient.invalidateQueries({ queryKey: monitorQueries });
    if (showingBalance) return void queryClient.invalidateQueries({ queryKey: balanceQueryKey });
    if (showingInsights) void queryClient.invalidateQueries({ queryKey: ["inventory-health-insights", scopeKey] });
    else if (showingActions) void queryClient.invalidateQueries(actionQueries);
    else void active.refetch();
  }

  return (
    <PageContainer width="wide">
      {isDetail && <Link className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "-ml-2")} to={href(root, backParams)}>
        <ArrowLeft aria-hidden="true" /> {backToActions ? "Back to Action Center" : backToAlerts ? "Back to alerts" : backToInsights ? "Back to insights" : "Back to stock worklist"}
      </Link>}
      <PageHeader title={isDetail ? detail.data?.variantName ?? "Variant inventory health" : "Inventory Health"}
        description={isDetail ? undefined : "Find stock that is tying up cash and see where to review it."}
        actions={<>
          {!isDetail && <select aria-label="Location scope" className={filterSelectClass} value={requestedLocation}
            onChange={(event) => changeParameters({ locationId: event.target.value === "all" ? null : event.target.value,
              page: null, recommendation: null, simulate: null, branch: null, returnToVariant: null })}>
            <option value="all">All accessible locations</option>
            {requestedLocation !== "all" && !locations.some((location) => location.id === requestedLocation) &&
              <option value={requestedLocation}>Selected location</option>}
            {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
          </select>}
          <Button type="button" variant="outline" onClick={refresh}
            disabled={!businessId || (showingAlerts || showingTrends ? monitorFetching : showingBalance ? balanceFetching : showingActions ? actionsFetching : showingInsights ? insightFetching : active.isFetching) || (isDetail && !variantId)}>
            <RefreshCw aria-hidden="true" /> Refresh
          </Button>
        </>}
      />
      {!isDetail && <nav className="flex flex-wrap gap-1 border-b" aria-label="Inventory Health views">
        {[
          { page: "overview", label: "Overview", to: href(root, overviewParams), icon: LayoutGrid },
          { page: "stock", label: "Stock worklist", to: currentTab === "stock" ? href(root, params) : toStock(), icon: ListFilter },
          { page: "insights", label: "Insights", to: href(root, showingInsights ? params : insightsParams), icon: ChartNoAxesColumnIncreasing },
          { page: "actions", label: "Action Center", to: href(root, showingActions ? params : actionsParams), icon: ClipboardList },
          { page: "alerts", label: "Alerts", to: href(root, alertsParams), icon: Bell },
          { page: "trends", label: "Trends", to: href(root, trendsParams), icon: ChartNoAxesCombined },
          ...(canTransfer ? [{ page: "balance", label: "Stock balancing", to: href(root, balanceParams), icon: ListFilter }] : []),
        ].map(({ page: tab, label, to, icon: Icon }) => <Link key={tab} to={to}
          aria-current={currentTab === tab ? "page" : undefined}
          className={cn("inline-flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
            currentTab === tab ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground")}>
          <Icon className="size-4" aria-hidden="true" /> {label}
        </Link>)}
      </nav>}
      {!isDetail && <InventoryReconciliationPanel key={`reconciliation:${scopeKey}`} scopeKey={scopeKey}
        locationId={requestedLocation} canViewCost={canViewCost} />}
      {showingAlerts ? <InventoryAlertPanel key={scopeKey} scopeKey={scopeKey} locationId={requestedLocation}
        canConfigure={canConfigureAlerts} owner={owner} enabled={Boolean(businessId)} locations={locations} variantLink={toDetail} />
      : showingTrends ? <Suspense fallback={<p role="status" className="text-sm text-muted-foreground">Loading inventory trends…</p>}>
        <InventoryTrendPanel key={scopeKey} scopeKey={scopeKey} locationId={requestedLocation}
          canViewCost={canViewCost} canViewTurnover={owner && canViewProfit && canViewCost && requestedLocation === "all"} enabled={Boolean(businessId)} />
      </Suspense>
      : showingBalance ? <StockBalancing scopeKey={scopeKey} locationId={requestedLocation} enabled={Boolean(businessId)} />
      : showingActions ? simulationVariant && simulationLocation ? <ClearanceSimulator
        key={`${scopeKey}:${simulationVariant}:${simulationLocation}`} scopeKey={scopeKey} variantId={simulationVariant}
        locationId={simulationLocation} canViewCost={canViewCost} canManagePromotions={canManagePromotions} back={fromSimulation}
        backLabel={returnToVariant ? "Back to variant" : "Back to Action Center"} />
        : <InventoryActionCenter key={scopeKey} scopeKey={scopeKey} filters={actionFilters} action={action}
          detailLink={toRecommendation} back={toActionList} simulateLink={toSimulation} variantLink={toDetail}
          canViewCost={canViewCost} canViewSupplier={canViewSupplier} canManagePromotions={canManagePromotions} update={changeParameters} />
      : showingInsights ? <InventoryInsights key={scopeKey} filters={insightFilters} scopeKey={scopeKey}
        enabled={Boolean(businessId)} bases={bases} canViewCost={canViewCost} update={changeParameters} link={toDetail} />
      : isDetail && !variantId ? (
        <EmptyState icon={CircleAlert} title="Variant not found" description="Open a variant from the stock worklist." />
      ) : active.isPending ? (
        <div role="status" aria-label="Loading inventory health" className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[0, 1, 2, 3].map((key) => <Skeleton key={key} className="h-24" />)}
          </div>
          <Skeleton className="h-48" />
        </div>
      ) : active.isError && !active.data ? (
        <div role="alert">
          <EmptyState icon={CircleAlert} title="Could not load inventory health" description={getErrorMessage(active.error)}
            action={<div className="flex gap-2">
              <Button variant="outline" onClick={() => void active.refetch()}>Try again</Button>
              {!isDetail && currentTab === "stock" && <Button variant="ghost" onClick={clearFilters}>Clear filters</Button>}
            </div>} />
        </div>
      ) : isDetail && detail.data ? <VariantHealthDetail data={detail.data} simulateLink={toSimulation} />
        : currentTab === "stock" && worklist.data ? <StockWorklist key={scopeKey} data={worklist.data}
          pending={worklist.isPlaceholderData} filters={filters} detailLink={toDetail} updateFilters={changeParameters} clearFilters={clearFilters} />
          : overview.data ? <HealthOverview data={overview.data} stockLink={toStock} /> : null}
    </PageContainer>
  );
}

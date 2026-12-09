import { lazy, Suspense } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { EmptyState } from "@/components/common/EmptyState";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ForecastDashboard, selectClass } from "./ForecastDashboard";
import { planningWindows, type PlanningDays } from "./inventoryIntelligence.api";
import { intelligencePath, positiveId } from "./inventoryIntelligence.presentation";

const VariantForecastDetail = lazy(() => import("./VariantForecastDetail"));

function duration(value: string | null): PlanningDays {
  return planningWindows.find((item) => String(item) === value) ?? 30;
}

export default function InventoryIntelligencePage() {
  const { variantId: pathVariant } = useParams();
  const variantId = positiveId(pathVariant);
  const [params, setParams] = useSearchParams();
  const businessId = useSessionStore((state) => state.businessId);
  const version = useSessionStore((state) => state.version);
  const userId = useSessionStore((state) => state.user?.id);
  const locations = useSessionStore((state) => state.locations);
  const activeLocationId = useSessionStore((state) => state.activeLocationId);
  const permissions = useSessionStore((state) => state.permissions);
  const canPlan = permissions.includes("*") || permissions.includes("purchases.view");
  const scopeKey = `${businessId}:${userId}:${version}`;
  const active = locations.filter(({ status }) => status === "active");
  const preferred = active.find(({ id }) => id === activeLocationId) ?? active.find(({ isDefault }) => isDefault) ?? active[0];
  const requested = params.get("locationId");
  const detail = pathVariant !== undefined;
  const branch = (detail ? params.get("branch") : null) ?? (requested === "all" ? null : requested);
  const location = branch === null ? preferred : active.find(({ id }) => id === positiveId(branch));
  const locationId = !detail && requested === "all" ? "all" : location?.id;
  const options = { window: duration(params.get("window")), horizon: duration(params.get("horizon")) };
  const valid = Boolean(businessId && active.length && locationId && (!detail || variantId));

  function change(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.set(key, value);
    if (!detail) next.delete("page");
    setParams(next);
  }

  const controls = <div className="grid gap-3 rounded-lg border bg-muted/25 p-3 sm:grid-cols-3">
    <label className="space-y-1 text-xs font-medium">Location
      <select aria-label="Location" className={selectClass} value={locationId ?? ""} onChange={(event) => change(detail ? "branch" : "locationId", event.target.value)}>
        {!detail && <option value="all">All accessible locations</option>}
        {active.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
      </select>
    </label>
    <label className="space-y-1 text-xs font-medium">Forecast horizon
      <select aria-label="Forecast horizon" className={selectClass} value={options.horizon} onChange={(event) => change("horizon", event.target.value)}>
        {planningWindows.map((value) => <option value={value} key={value}>Next {value} days</option>)}
      </select>
    </label>
    <label className="space-y-1 text-xs font-medium">Sales history
      <select aria-label="Sales history" className={selectClass} value={options.window} onChange={(event) => change("window", event.target.value)}>
        {planningWindows.map((value) => <option value={value} key={value}>Last {value} days</option>)}
      </select>
    </label>
  </div>;

  return <PageContainer width="wide">
    {!valid || locationId === undefined ? <>
      <PageHeader title="Inventory Intelligence" />
      <EmptyState title={active.length === 0 ? "No accessible inventory location" : "Forecast scope unavailable"}
        description={active.length === 0 ? "Forecasts are calculated for active locations you can access." : "Open forecasts to select an accessible location and variant."}
        action={active.length ? <Link to={intelligencePath} className={buttonVariants({ variant: "outline" })}>Open forecasts</Link> : undefined} />
    </> : detail && variantId && location ? <Suspense fallback={<Skeleton role="status" aria-label="Loading forecast details" className="h-60 w-full" />}>
      <VariantForecastDetail variantId={variantId} branch={location.id} branchName={location.name} params={params}
        options={options} scopeKey={scopeKey} canPlan={canPlan} controls={controls} />
    </Suspense> : <ForecastDashboard params={params} setParams={setParams} locationId={locationId} options={options}
      canPlan={canPlan} scopeKey={scopeKey} controls={controls} />}
  </PageContainer>;
}

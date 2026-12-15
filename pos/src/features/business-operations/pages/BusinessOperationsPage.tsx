import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { CheckCircle2, CircleDashed, ExternalLink, Store } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionStore, type BusinessMode } from "@/auth/sessionStore";
import { refreshSessionContext } from "@/api/axios";
import {
  apiErrorMessage,
  type BusinessOperationsSummary, type ModeChange,
} from "../businessOperations.api";
import { useBusinessOperations, useChangeBusinessMode } from "../hooks/useBusinessOperations";

const MODE_OPTIONS: {
  value: BusinessMode;
  label: string;
  description: string;
}[] = [
  {
    value: "physical_only",
    label: "Physical shop only",
    description:
      "Sell at the counter. New online sales stop.",
  },
  {
    value: "online_only",
    label: "Online only",
    description:
      "Sell through WooCommerce or a storefront. No register or counter required — one stock location serves fulfillment.",
  },
  {
    value: "omnichannel",
    label: "Physical + online",
    description:
      "Run the register and online channels side by side on shared inventory.",
  },
];

const WEBSITE_URL =
  import.meta.env.VITE_WEBSITE_URL || "http://localhost:3001";

function ReadinessRow({
  done,
  label,
  hint,
}: {
  done: boolean;
  label: string;
  hint: string;
}) {
  return (
    <li className="flex items-start gap-2.5">
      {done ? (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-green-600" />
      ) : (
        <CircleDashed className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      )}
      <div className="min-w-0">
        <p className={done ? "text-sm" : "text-sm font-medium"}>{label}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
    </li>
  );
}

function ModeCard({
  option,
  active,
  disabled,
  onSelect,
}: {
  option: (typeof MODE_OPTIONS)[number];
  active: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled || active}
      className={
        active
          ? "flex-1 rounded-xl border-2 border-primary bg-primary/5 p-4 text-left"
          : "flex-1 rounded-xl border border-border p-4 text-left transition-colors hover:border-primary/50 disabled:cursor-not-allowed disabled:opacity-60"
      }
    >
      <div className="flex items-center gap-2">
        <Store className="size-4 text-primary" />
        <span className="text-sm font-semibold">{option.label}</span>
        {active ? (
          <span className="ml-auto rounded-full bg-primary px-2 py-0.5 text-[10px] font-medium text-primary-foreground">
            Active
          </span>
        ) : null}
      </div>
      <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
        {option.description}
      </p>
    </button>
  );
}

export function BusinessOperationsPage() {
  const { hasPermission } = usePermissions();
  const businessMode = useSessionStore((state) => state.businessMode);
  const queryClient = useQueryClient();
  const operationsQuery = useBusinessOperations();

  const canManage = hasPermission("settings.edit");
  const changeMode = useChangeBusinessMode(async () => {
    toast.add({ type: "success", description: "Business mode updated." });
    // The sidebar/route guards read the mode from the session snapshot.
    await refreshSessionContext();
  });

  const operations: BusinessOperationsSummary | undefined =
    operationsQuery.data;
  const effectiveMode: BusinessMode | null =
    operations?.mode ?? businessMode ?? null;

  const [pending,review]=useState<ModeChange>();
  const impact=operations?.channels?.impact;
  const allowed=canManage && operations?.channels?.blocked.mode===null && !operationsQuery.isError && !changeMode.isPending;
  const closing=pending?.mode==="physical_only";
  const counter=pending?.mode==="online_only";
  const stale=impact?.revision!==pending?.revision;
  const blockers=impact && (closing ? impact.stores.length+impact.hosted.length+impact.orders+impact.holds+impact.unpaid :
    counter ? impact.shifts+impact.carts+impact.allocations+impact.conflicts : 0);
  const disabled=!allowed||!!blockers||stale||!!(counter&&impact?.terminals&&!pending?.devicesSynced);
  async function confirmMode(){
    if(!pending||disabled)return;
    try{await changeMode.mutateAsync(pending)}
    catch(err){toast.add({type:"error",description:apiErrorMessage(err,"Refresh business operations to verify the current mode."),priority:"high"})}
    finally{review(undefined)}
  }

  return (
    <PageContainer width="narrow">
      <PageHeader
        title="Business Operations"
        description="Review open work and channel access before changing how you sell."
      />

      {operations && operations.subscription.accessMode !== "full" ? (
        <Card>
          <CardContent className="text-sm text-muted-foreground">
            Renew this subscription before switching business mode.
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-3">
            {MODE_OPTIONS.map((option) => (
              <ModeCard
                key={option.value}
                option={option}
                active={effectiveMode === option.value}
                disabled={!allowed}
                onSelect={() => impact&&review({mode:option.value,revision:impact.revision,devicesSynced:false})}
              />
            ))}
          </div>
          {pending&&impact&&<section className="space-y-3 rounded-xl bg-muted p-4 text-sm" aria-live="polite">
            <h3 className="font-semibold">{impact.name} → {MODE_OPTIONS.find(o=>o.value===pending.mode)?.label}</h3>
            {stale&&<p role="alert">Business activity changed. Choose the mode again to review current work.</p>}
            <p>Stock and sales history stay in place. Your plan stays the same.</p>
            {!impact.sources&&!closing&&<p>We will create a {counter?"warehouse":"store"} for online fulfillment.</p>}
            {!counter&&!impact.registers&&<Link to="/locations" className="underline">Set up a store and register before selling at the counter.</Link>}
            {closing?<div className="space-y-2">
              <p>Pause checkout on external sites. {impact.keys} keys and {impact.hooks} webhooks will pause until you resume them individually.</p>
              {impact.stores.map(s=><p key={s.id}>Disconnect {s.name} ({s.status})</p>)}
              {impact.hosted.map(s=><p key={s.id}>Archive {s.name} ({s.status})</p>)}
              <a className="block underline" href={WEBSITE_URL+"/account/integrations"}>Manage stores and keys</a>
              <a className="block underline" href={WEBSITE_URL+"/account/orders"}>Review {impact.orders} open orders, {impact.holds} stock holds and {impact.unpaid} unpaid orders</a>
            </div>:counter?<div className="space-y-2">
              <p>New counter sales and shifts will stop. Check any promised pickups.</p>
              <Link className="block underline" to="/register">Close open shifts ({impact.shifts})</Link>
              <Link className="block underline" to="/">Finish held sales ({impact.carts})</Link>
              <p>Reconcile offline allocations ({impact.allocations}) and sync conflicts ({impact.conflicts}).</p>
              {impact.terminals>0&&<label><input type="checkbox" checked={pending.devicesSynced} onChange={e=>review({...pending,devicesSynced:e.target.checked})}/> I synced all {impact.terminals} terminals and verified no sales are waiting.</label>}
            </div>:<p>Both channels will be available. Set up each website and resume paused credentials separately.</p>}
            {!!blockers&&<p role="alert">Finish the open work above, then refresh.</p>}
            <div className="flex flex-wrap gap-4">
              <button disabled={disabled} className="rounded-lg bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50" onClick={confirmMode}>Confirm change</button>
              <button disabled={changeMode.isPending} onClick={()=>review(undefined)}>Cancel</button>
              <button disabled={changeMode.isPending} onClick={()=>{review(undefined);void operationsQuery.refetch()}}>Refresh review</button>
            </div>
          </section>}
          {!canManage ? (
            <p className="text-xs text-muted-foreground">
              Only roles with settings edit permission can change the
              operating model.
            </p>
          ) : null}
        </CardContent>
      </Card>

      {operationsQuery.isPending ? (
        <div className="space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : operationsQuery.isError ? (
        <Card>
          <CardContent className="text-sm text-destructive" role="alert">
            Could not load the operations snapshot.{" "}
            <button
              type="button"
              className="font-medium underline underline-offset-2"
              onClick={() => void operationsQuery.refetch()}
            >
              Retry
            </button>
          </CardContent>
        </Card>
      ) : operations ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardContent>
              <h2 className="text-sm font-semibold">Physical store</h2>
              <ul className="mt-3 space-y-3">
                <ReadinessRow
                  done={operations.readiness.stockSourceReady}
                  label="Stock location"
                  hint={`${operations.counts.activeLocations} active location${operations.counts.activeLocations === 1 ? "" : "s"} — every channel fulfills from a location`}
                />
                <ReadinessRow
                  done={operations.readiness.registerReady}
                  label="Register configured"
                  hint={`${operations.counts.activeRegisters} active register${operations.counts.activeRegisters === 1 ? "" : "s"} — counter sales and drawer sessions`}
                />
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardContent>
              <h2 className="text-sm font-semibold">Online selling</h2>
              <ul className="mt-3 space-y-3">
                <ReadinessRow
                  done={operations.readiness.catalogReady}
                  label="Product catalog"
                  hint={`${operations.counts.products} product${operations.counts.products === 1 ? "" : "s"} in the catalog`}
                />
                <ReadinessRow
                  done={operations.readiness.onlineChannelConnected}
                  label="Channel connected"
                  hint={"Store connections "+operations.counts.connectedChannels+" · Enabled keys "+operations.channels.impact.keys+" · Published sites "+operations.channels.impact.hosted.filter(s=>s.status==="published").length}
                />
                <ReadinessRow
                  done={operations.readiness.hostedStorefrontCreated}
                  label="Hosted storefront"
                  hint={`${operations.counts.hostedStorefronts} storefront${operations.counts.hostedStorefronts === 1 ? "" : "s"} created (plan permitting)`}
                />
              </ul>
            </CardContent>
          </Card>
        </div>
      ) : null}

      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-muted-foreground">Related setup:</span>
          <Link
            to="/locations"
            className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
          >
            Locations
          </Link>
          {/* WP-016: mode-appropriate quick links — after switching to
              online-only the register route is mode-blocked and would 403. */}
          {effectiveMode !== "online_only" ? (
            <Link
              to="/register"
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            >
              Registers
            </Link>
          ) : null}
          {effectiveMode !== "physical_only" ? (
            <a
              href={`${WEBSITE_URL}/account/integrations`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            >
              Channels & integrations
              <ExternalLink className="size-3.5 text-muted-foreground" />
            </a>
          ) : null}
          {effectiveMode !== "physical_only" ? (
            <a
              href={`${WEBSITE_URL}/account/online-store`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            >
              Hosted storefront
              <ExternalLink className="size-3.5 text-muted-foreground" />
            </a>
          ) : null}
        </CardContent>
      </Card>
    </PageContainer>
  );
}

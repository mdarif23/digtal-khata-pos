import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import {
  channels, exportIntelligence, intelligenceError, intelligenceGet, intelligencePost, money, percent, useIntelligence,
  type Campaign, type Dashboard, type Filters, type Pair, type Segment,
} from "./customerIntelligence.api";

import { AcquisitionReport } from "./CustomerAcquisition";

const segments = ["Champion", "Repeat", "At risk", "New / one-time"];
const field = "h-9 rounded-md border bg-background px-2 text-sm";

export function IntelligencePanel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="space-y-3 rounded-xl border bg-card p-4"><h2 className="font-semibold">{title}</h2>{children}</section>;
}

export function ProfileMetric({ name, value }: { name: string; value: ReactNode }) {
  return <div className="rounded-lg border bg-card p-4"><div className="text-sm text-muted-foreground">{name}</div><div className="mt-1 text-xl font-semibold tabular-nums">{value}</div></div>;
}

export function OfferAudience({ filters, customerId }: { filters?: Filters; customerId?: number }) {
  const [selected, setSelected] = useState("");
  const [savedCount, setSavedCount] = useState<number>();
  const drafts = useIntelligence<{ id: number; name: string; audience: number }[]>("/offers");
  const mutation = useMutation({
    mutationFn: () => intelligencePost<{ audience: number }>("/offers/" + selected + "/audience",
      { ...(customerId ? { customerId } : { filters }), confirm: true }),
    onSuccess: ({ audience }) => { setSavedCount(audience); void drafts.refetch(); },
  });
  return <IntelligencePanel title="Personalized offers">
    <p className="text-sm text-muted-foreground">Target an inactive discount at this location to {customerId ? "this customer" : "the customers matching your applied filters"}. Saving replaces its previous audience.</p>
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-sm">Draft discount<select className={field} value={selected} onChange={(event) => { setSelected(event.target.value); setSavedCount(undefined); }}>
        <option value="">Choose a draft</option>{drafts.data?.map((draft) => <option key={draft.id} value={draft.id}>{draft.name} · {draft.audience} targeted</option>)}
      </select></label>
      <Button disabled={!selected || mutation.isPending} onClick={() => mutation.mutate()}>Save offer audience</Button>
      <Link to="/pricing/promotions" className="px-2 py-1 text-sm text-primary underline">Open promotions and profitability preview</Link>
    </div>
    {savedCount !== undefined && <p role="status" className="text-sm">Saved an audience of {savedCount}.</p>}
    {(drafts.error || mutation.error) && <p role="alert" className="text-sm text-destructive">{intelligenceError(drafts.error ?? mutation.error)}</p>}
  </IntelligencePanel>;
}

function Campaigns({ filters, currency }: { filters: Filters; currency?: string | undefined }) {
  const { hasPermission } = usePermissions();
  const client = useQueryClient();
  const campaigns = useIntelligence<Campaign[]>("/campaigns");
  const [preview, setPreview] = useState("");
  const [performance, setPerformance] = useState<{ id: number; associatedOrders: number; netSales: number | null }>();
  const [performanceError, setPerformanceError] = useState("");
  const loadPerformance = async (id: number) => {
    setPerformanceError("");
    try {
      setPerformance({ id, ...await intelligenceGet<{ associatedOrders: number; netSales: number | null }>("/campaigns/" + id + "/performance") });
    } catch (error) {
      setPerformanceError(intelligenceError(error));
    }
  };
  const [scheduleFor, setScheduleFor] = useState<number | null>(null);
  const schedule = useMutation({
    mutationFn: (input: { id: number; at: string; unitCostMinor: number | null }) =>
      intelligencePost("/campaigns/" + input.id + "/schedule", { at: input.at, unitCostMinor: input.unitCostMinor }),
    onSuccess: () => { setScheduleFor(null); void client.invalidateQueries({ queryKey: ["customer-intelligence"] }); },
  });
  const [recipientCampaign, setRecipientCampaign] = useState<number | null>(null);
  const [prepared, setPrepared] = useState<{ uri: string; channel: string }>();
  const recipients = useIntelligence<{ id: number; name: string }[]>("/campaigns/" + recipientCampaign + "/recipients", undefined, recipientCampaign !== null);
  const prepare = useMutation({
    mutationFn: ({ campaign, customer }: { campaign: number; customer: number }) =>
      intelligencePost<{ uri: string; channel: string }>("/campaigns/" + campaign + "/recipients/" + customer + "/prepare", { confirm: true }),
    onMutate: () => setPrepared(undefined),
    onSuccess: (message) => { setPrepared(message); void client.invalidateQueries({ queryKey: ["customer-intelligence"] }); },
  });
  const mutation = useMutation({
    mutationFn: async (action: { id?: number; decision?: "approve" | "cancel"; name?: string; channel?: string; message?: string; promotionId?: number }) => {
      if (action.name) await intelligencePost("/campaigns", { name: action.name, channel: action.channel, message: action.message, promotionId: action.promotionId, filters });
      else if (action.decision) await intelligencePost(`/campaigns/${action.id}/${action.decision}`);
      else {
        const data = await intelligenceGet<{ matched: number; eligible: number }>(`/campaigns/${action.id}/preview`);
        setPreview(`Campaign #${action.id} has ${data.matched} matching customers and ${data.eligible} currently eligible contacts.`);
      }
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    mutation.mutate({ name: String(form.get("name")).trim(), channel: String(form.get("channel")), message: String(form.get("message")),
      ...(form.get("promotionId") ? { promotionId: Number(form.get("promotionId")) } : {}) });
  }
  return <IntelligencePanel title="Customer campaigns">
    <p className="text-sm text-muted-foreground">A draft uses the applied filters at the active location and a 90-day inactivity threshold when purchase cadence is unavailable. Preview the consent-eligible audience before approval.</p>
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-sm">Campaign name<Input name="name" required maxLength={100} /></label>
      <label className="grid gap-1 text-sm">Channel<select className={field} name="channel"><option value="email">Email</option><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option></select></label>
      <label className="grid w-full gap-1 text-sm sm:max-w-lg">Message<textarea name="message" required maxLength={1000} className="min-h-16 rounded-md border bg-background p-2" /></label>
      {hasPermission("promotions.view") && <label className="grid gap-1 text-sm">Targeted promotion ID (optional)<Input name="promotionId" type="number" min={1} max={2147483647} /></label>}
      <Button type="submit" disabled={mutation.isPending}>Create draft</Button>
    </form>
    {preview && <p role="status" className="text-sm">{preview}</p>}
    {(campaigns.error || mutation.error || schedule.error) && <p role="alert" className="text-sm text-destructive">{intelligenceError(campaigns.error ?? mutation.error ?? schedule.error)}</p>}
    <ul className="divide-y">
      {(campaigns.data ?? []).map((campaign) => <li key={campaign.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <span>{campaign.name} <small className="text-muted-foreground">· {campaign.channel} · {campaign.status}{campaign.status === "approved" && ` · ${campaign.currentlyConsented} of ${campaign.audience} still eligible`}</small></span>
        <div className="flex flex-wrap gap-2">
          {campaign.status === "approved" && campaign.channel !== "whatsapp" && hasPermission("comms.manage") && hasPermission("customers.intelligence.approve_campaigns") &&
            <Button size="sm" variant="outline" onClick={() => setScheduleFor(campaign.id)}>Schedule sending</Button>}
          {campaign.status === "approved" && hasPermission("comms.manage") && <Button size="sm" variant="outline" onClick={() => { setPrepared(undefined); setRecipientCampaign(campaign.id); }}>Prepare contact ({campaign.prepared} prepared)</Button>}
          {campaign.promotionId !== null && <Button size="sm" variant="outline" onClick={() => void loadPerformance(campaign.id)}>Associated sales</Button>}
          <Button size="sm" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ id: campaign.id })}>Preview</Button>
          {hasPermission("customers.intelligence.approve_campaigns") && ["draft", "approved", "scheduled"].includes(campaign.status) && <>
            {campaign.status === "draft" && <Button size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate({ id: campaign.id, decision: "approve" })}>Approve audience</Button>}
            <Button size="sm" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ id: campaign.id, decision: "cancel" })}>Cancel</Button>
          </>}
        </div>
        {campaign.scheduledAt && <p className="w-full text-sm text-muted-foreground">
          Scheduled {new Date(campaign.scheduledAt).toLocaleString()} · {campaign.accepted} accepted · {campaign.skipped} skipped · {campaign.needsReview} to review
          {campaign.unitCost !== null && " · Estimated accepted cost " + money(campaign.unitCost * campaign.accepted, currency)}
        </p>}
      </li>)}
    </ul>
    {scheduleFor !== null && <form className="flex flex-wrap items-end gap-2 rounded-md border p-3" onSubmit={(event) => {
      event.preventDefault();
      const input = new FormData(event.currentTarget);
      const cost = input.get("cost");
      schedule.mutate({ id: scheduleFor, at: new Date(String(input.get("at"))).toISOString(),
        unitCostMinor: cost ? Math.round(Number(cost) * 100) : null });
    }}>
      <label className="grid gap-1 text-sm">Send at (your local time)<Input type="datetime-local" name="at" required /></label>
      <label className="grid gap-1 text-sm">Estimated cost per message<Input type="number" min={0} max={10000} step="0.01" name="cost" /></label>
      <Button type="submit" disabled={schedule.isPending}>Confirm schedule</Button>
      <Button type="button" variant="ghost" onClick={() => setScheduleFor(null)}>Close</Button>
      <p className="w-full text-sm text-muted-foreground">Eligible messages go out between 9 am and 8 pm in the business timezone.</p>
    </form>}
    {performanceError && <p role="alert" className="text-sm text-destructive">{performanceError}</p>}
    {performance && <p role="status" className="text-sm">Campaign #{performance.id} · {performance.associatedOrders} associated sales · {money(performance.netSales, currency)} in net sales. Association uses linked offer redemptions within 30 days of manual preparation or provider acceptance.</p>}
    {recipientCampaign !== null && <div className="space-y-2 rounded-md border p-3">
      <div className="flex justify-between gap-2"><strong>Available recipients for campaign #{recipientCampaign}</strong><Button size="sm" variant="ghost" onClick={() => { setRecipientCampaign(null); setPrepared(undefined); }}>Close</Button></div>
      {(recipients.error || prepare.error) && <p role="alert" className="text-destructive">{intelligenceError(recipients.error ?? prepare.error)}</p>}
      {recipients.data?.map((customer) => <div key={customer.id} className="flex items-center justify-between gap-2 text-sm"><span>{customer.name}</span><Button size="sm" variant="outline" disabled={prepare.isPending} onClick={() => prepare.mutate({ campaign: recipientCampaign, customer: customer.id })}>Prepare message</Button></div>)}
      {recipients.data?.length === 0 && <p className="text-sm">No additional eligible recipients.</p>}
      {prepared && <a className="block text-sm text-primary underline" href={prepared.uri} target={prepared.channel === "whatsapp" ? "_blank" : undefined} rel="noreferrer">Open message in {prepared.channel === "whatsapp" ? "WhatsApp" : prepared.channel === "sms" ? "SMS" : "email"} for review</a>}
    </div>}
  </IntelligencePanel>;
}

export function CustomerIntelligencePage() {
  const sessionVersion = useSessionStore((session) => session.version);
  const { hasPermission, permissions } = usePermissions();
  const client = useQueryClient();
  const [filters, setFilters] = useState<Filters>({});
  const [offset, setOffset] = useState(0);
  const [periodDays, setPeriod] = useState(30);
  const [inactivityDays, setInactivity] = useState(90);
  const [scope, setScope] = useState("location");
  const [channel, setChannel] = useState("");
  const [sort, setSort] = useState("netSales");
  const [pairsOpen, setPairsOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const quality = useIntelligence<{ total: number; noContact: number; malformedEmail: number; sharedEmailGroups: number; linkedProfiles: number }>(
    "/data-quality", undefined, qualityOpen && permissions.includes("*"),
  );
  const dashboard = useIntelligence<Dashboard>("/dashboard", { ...filters, offset, sort, periodDays, inactivityDays, scope, channel: channel || undefined });
  const saved = useIntelligence<Segment[]>("/segments");
  const pairs = useIntelligence<Pair[]>("/baskets", undefined, pairsOpen);
  const save = useMutation({
    mutationFn: (name: string) => intelligencePost("/segments", { name, filters }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  const data = dashboard.data;
  const csv = useMutation({ mutationFn: () => exportIntelligence({ ...filters, periodDays, inactivityDays, scope, channel: channel || undefined }) });

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const min = form.get("minPurchases");
    const recent = form.get("maxRecency");
    const minSales = form.get("minSales");
    const minNetSales = minSales ? Math.round(Number(minSales) * 100) : undefined;
    const label = form.get("segment");
    setFilters({ ...(min ? { minPurchases: Number(min) } : {}), ...(recent ? { maxRecency: Number(recent) } : {}),
      ...(label ? { segment: String(label) } : {}), ...(minNetSales === undefined ? {} : { minNetSales }) });
    setOffset(0);
    setPeriod(Number(form.get("periodDays")));
    setInactivity(Number(form.get("inactivityDays")));
    setScope(String(form.get("scope")));
    setChannel(String(form.get("channel")));
  }

  return <main className="mx-auto w-full max-w-7xl space-y-5 p-4 md:p-6">
    <header className="space-y-1">
      <Link to="/customer" className="text-sm text-primary underline">Customers</Link>
      <h1 className="text-2xl font-semibold">Customer intelligence</h1>
      {data && <p className="text-sm text-muted-foreground">Reporting period {data.periodStart} through {data.asOf}</p>}
    </header>
    <IntelligencePanel title="Reporting scope and audience">
      <form onSubmit={apply} className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">Locations<select name="scope" className={field}><option value="location">Active location</option><option value="assigned">All accessible locations</option></select></label>
        <label className="grid gap-1 text-sm">Channel<select name="channel" className={field}><option value="">All channels</option>{Object.entries(channels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label className="grid gap-1 text-sm">Period<select name="periodDays" defaultValue="30" className={field}>{[7, 30, 90, 365].map((days) => <option key={days} value={days}>{days} days</option>)}</select></label>
        <label className="grid gap-1 text-sm">Inactivity days<Input name="inactivityDays" className="w-28" type="number" min={7} max={730} defaultValue={90} required /></label>
        <label className="grid gap-1 text-sm">Minimum purchases<Input name="minPurchases" className="w-32" type="number" min={1} max={25000} /></label>
        <label className="grid gap-1 text-sm">Maximum days since purchase<Input name="maxRecency" className="w-32" type="number" min={0} max={36500} /></label>
        <label className="grid gap-1 text-sm">Minimum net sales<Input name="minSales" className="w-32" type="number" min={0} max={100000000000} step="0.01" /></label>
        <label className="grid gap-1 text-sm">Segment<select name="segment" className={field}><option value="">Any segment</option>{segments.map((label) => <option key={label}>{label}</option>)}</select></label>
        <Button type="submit">Apply</Button>
      </form>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">Saved segment<select className={field} defaultValue="" onChange={(event) => {
          const selected = saved.data?.find(({ id }) => id === Number(event.target.value));
          setFilters(selected?.filters ?? {});
          setOffset(0);
        }}><option value="">Choose a segment</option>{saved.data?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>
        {hasPermission("customers.intelligence.segments") && <form className="flex items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          const name = String(new FormData(event.currentTarget).get("segmentName")).trim();
          if (name) save.mutate(name);
        }}><label className="grid gap-1 text-sm">Segment name<Input name="segmentName" required maxLength={100} /></label><Button type="submit" disabled={save.isPending} variant="outline">Save applied filters</Button></form>}
      </div>
      {(saved.error || save.error) && <p role="alert" className="text-sm text-destructive">{intelligenceError(saved.error ?? save.error)}</p>}
    </IntelligencePanel>
    {dashboard.isPending && <p role="status">Loading customer metrics…</p>}
    {dashboard.error && <p role="alert" className="text-destructive">{intelligenceError(dashboard.error)}</p>}
    {data && <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <ProfileMetric name="Net merchandise sales" value={money(data.summary.netSales, data.currency)} />
        <ProfileMetric name="Anonymous sales" value={money(data.anonymous.netSales, data.currency)} />
        <ProfileMetric name="New customers" value={data.newCustomers} />
        <ProfileMetric name="Returning customers" value={data.returningCustomers} />
        <ProfileMetric name="New customer revenue" value={money(data.newSales, data.currency)} />
        <ProfileMetric name="Returning customer revenue" value={money(data.returningSales, data.currency)} />
        <ProfileMetric name="Repeat purchase rate" value={percent(data.repeatRate)} />
        <ProfileMetric name="Prior-period retention" value={percent(data.retentionRate)} />
        {hasPermission("reports.profit.view") && <ProfileMetric name="Recorded gross profit" value={money(data.summary.grossProfit, data.currency)} />}
      </div>
      <IntelligencePanel title="Customer rankings">
        <div className="flex flex-wrap justify-between gap-2 text-sm">
          <p>{data.totalCustomers} {data.totalCustomers === 1 ? "customer matches" : "customers match"} the applied filters.</p>
          <label>Sort by <select className={field} value={sort} onChange={(e) => { setSort(e.target.value); setOffset(0); }}>
            <option value="netSales">Net sales</option><option value="purchases">Purchases</option><option value="recency">Most recent</option>
            {hasPermission("reports.profit.view") && <option value="grossProfit">Gross profit</option>}
          </select></label>
        </div>
        {hasPermission("customers.view_ledger") && <Button size="sm" variant="outline" disabled={!data.totalCustomers || csv.isPending} onClick={() => csv.mutate()}>Export filtered metrics</Button>}
        {csv.error && <p role="alert" className="text-sm text-destructive">{intelligenceError(csv.error)}</p>}
        <div className="overflow-x-auto"><table className="w-full min-w-[660px] text-sm">
          <thead className="text-left text-muted-foreground"><tr>{["Customer", "Segment", "RFM", "Purchases", "Lifetime net sales", "Next action"].map((name) => <th key={name} className="p-2">{name}</th>)}</tr></thead>
          <tbody className="divide-y">{data.customers.map((row) => <tr key={row.id}>
            <td className="p-2"><Link to={`/customers/${row.id}`} className="text-primary underline">{row.name}</Link></td>
            <td className="p-2">{row.segment}</td><td className="p-2">{row.rfm.join(" / ")}</td><td className="p-2">{row.purchases}</td>
            <td className="p-2 tabular-nums">{money(row.netSales, data.currency)}</td><td className="p-2">{row.recommendation ?? "—"}</td>
          </tr>)}</tbody>
        </table></div>
        {data.customers.length === 0 && <p className="text-sm text-muted-foreground">No identified purchasing customers match these filters.</p>}
        <div className="flex gap-2"><Button size="sm" variant="outline" disabled={!offset} onClick={() => setOffset(offset - 50)}>Previous</Button><Button size="sm" variant="outline" disabled={offset + 50 >= data.totalCustomers} onClick={() => setOffset(offset + 50)}>Next</Button></div>
      </IntelligencePanel>
      <div className="grid gap-4 md:grid-cols-2">
        <IntelligencePanel title="Transaction channels">{data.byChannel.map((row) => <div key={row.channel} className="flex justify-between text-sm"><span>{channels[row.channel]} · {row.purchases} purchases</span><span>{money(row.netSales, data.currency)}</span></div>)}</IntelligencePanel>
        <IntelligencePanel title="Segment sizes">{Object.entries(data.segments).map(([label, count]) => <div key={label} className="flex justify-between text-sm"><span>{label}</span><span>{count}</span></div>)}</IntelligencePanel>
      </div>
      {data.loyalty && data.loyalty.length > 0 && <IntelligencePanel title="Loyalty participation">
        <p className="text-sm text-muted-foreground">Selected-period purchases grouped by current tier or recorded membership.</p>
        {data.loyalty.map((tier) => <div className="flex justify-between gap-2 text-sm" key={tier.tier}><span>{tier.tier} · {tier.customers} customers · {tier.purchases} purchases</span><span>{money(tier.netSales, data.currency)}</span></div>)}
      </IntelligencePanel>}
      <IntelligencePanel title="Monthly customer trends">
        <p className="text-sm">First-to-second purchase conversion {percent(data.secondPurchase.rate)} · Average {data.secondPurchase.meanDays === null ? "—" : data.secondPurchase.meanDays.toFixed(1)} days to second purchase</p>
        <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm"><thead><tr>
          <th className="p-2">Month</th><th>Active customers</th><th>Returning customers</th><th>Net sales</th>
          {hasPermission("reports.profit.view") && <th>Gross profit</th>}
        </tr></thead><tbody className="divide-y">{data.monthly.map((row) => <tr key={row.month}>
          <th scope="row" className="p-2">{row.month}</th><td>{row.customers}</td><td>{row.returning}</td><td>{money(row.netSales, data.currency)}</td>
          {hasPermission("reports.profit.view") && <td>{money(row.profit, data.currency)}</td>}
        </tr>)}</tbody></table></div>
      </IntelligencePanel>
      <IntelligencePanel title="Monthly cohort retention">
        <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead><tr><th scope="col">First purchase</th><th scope="col">Customers</th>{Array.from({ length: 12 }, (_, month) => <th scope="col" key={month} className="p-2">M{month}</th>)}</tr></thead>
          <tbody className="divide-y">{data.cohorts.map((cohort) => <tr key={cohort.month} className="text-center"><th scope="row">{cohort.month}</th><td>{cohort.customers}</td>{cohort.retention.map((rate, month) => <td className={rate ? "bg-primary/10 p-2" : "p-2"} key={month}>{percent(rate)}</td>)}</tr>)}</tbody>
        </table></div><p className="text-sm text-muted-foreground">Only completed observation months show retention rates.</p>
      </IntelligencePanel>
      <IntelligencePanel title="Historical purchase-window backtest">
        <p className="text-sm text-muted-foreground">Historical estimates use retained purchase dates from the reporting scope.</p>
        <p className="text-sm">{data.predictionEvaluation.samples} historical predictions · {percent(data.predictionEvaluation.windowHitRate)} within window · {data.predictionEvaluation.meanAbsoluteErrorDays?.toFixed(1) ?? "—"} days mean absolute error</p>
      </IntelligencePanel>
    </>}
    <IntelligencePanel title="Frequently purchased together">
      <Button variant="outline" onClick={() => setPairsOpen(!pairsOpen)}>{pairsOpen ? "Hide product pairs" : "Analyze active location"}</Button>
      {pairsOpen && pairs.isPending && <p role="status">Analyzing recent baskets…</p>}
      {pairsOpen && pairs.error && <p role="alert">{intelligenceError(pairs.error)}</p>}
      {pairsOpen && pairs.data?.length === 0 && <p className="text-sm text-muted-foreground">No in-stock pairs meet the evidence threshold.</p>}
      {pairsOpen && pairs.data?.map((pair) => <p className="text-sm" key={`${pair.leftVariantId}-${pair.rightVariantId}`}>{pair.leftName} + {pair.rightName} · {percent(pair.support)} of {pair.baskets} baskets · {pair.lift.toFixed(2)}× lift</p>)}
      {hasPermission("promotions.view") && <Link className="block text-sm text-primary underline" to="/pricing/promotions">Review bundle and promotion pricing</Link>}
    </IntelligencePanel>
    {permissions.includes("*") && <AcquisitionReport key={"acquisition-" + sessionVersion} currency={data?.currency} canWrite={hasPermission("reports.financial.view")} />}
    {permissions.includes("*") && <IntelligencePanel title="Directory data quality">
      <Button variant="outline" onClick={() => setQualityOpen(!qualityOpen)}>{qualityOpen ? "Hide directory checks" : "Check directory"}</Button>
      {qualityOpen && quality.isPending && <p role="status">Checking the business directory…</p>}
      {qualityOpen && quality.error && <p role="alert">{intelligenceError(quality.error)}</p>}
      {qualityOpen && quality.data && <p className="text-sm">{quality.data.noContact} of {quality.data.total} customers without contact details · {quality.data.malformedEmail} malformed emails · {quality.data.sharedEmailGroups} shared email groups · {quality.data.linkedProfiles} linked profiles</p>}
    </IntelligencePanel>}
    {hasPermission("promotions.manage") && <OfferAudience key={"offers-" + sessionVersion} filters={filters} />}
    {hasPermission("customers.intelligence.campaigns") && <Campaigns key={"campaigns-" + sessionVersion} filters={filters} currency={data?.currency} />}
  </main>;
}

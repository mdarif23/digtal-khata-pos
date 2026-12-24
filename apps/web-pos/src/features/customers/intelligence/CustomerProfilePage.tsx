import { useState, type FormEvent } from "react";
import { Link, useParams } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePermissions } from "@/hooks/usePermissions";
import { AcquisitionEvidence } from "./CustomerAcquisition";
import { IntelligencePanel, OfferAudience, ProfileMetric } from "./CustomerIntelligencePage";
import {
  channels, intelligenceError, intelligenceGet, intelligencePost, money, percent, saveMarketingPreference, setFeedbackStatus, useIntelligence,
  type LinkReview, type Match, type Profile,
} from "./customerIntelligence.api";

function IdentityReview({ profile, currency }: { profile: Profile["customer"]; currency: string }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [review, setReview] = useState<{ targetId: number; data: LinkReview }>();
  const matches = useIntelligence<Match[]>(`/identity/${profile.id}/matches`, undefined, open);
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (input: { targetId: number; confirm?: boolean; undo?: boolean }) => {
      if (input.confirm) {
        await intelligencePost(`/identity/${profile.id}/link`, { targetId: input.targetId, confirm: true, undo: input.undo ?? false });
        setReview(undefined);
        return client.invalidateQueries({ queryKey: ["customer-intelligence"] });
      }
      const data = await intelligenceGet<LinkReview>(`/identity/${profile.id}/review/${input.targetId}`);
      setReview({ targetId: input.targetId, data });
    },
  });
  return <IntelligencePanel title="Customer identity">
    {profile.canonicalId !== profile.id ? <>
      <p className="text-sm">Activity is linked to <Link className="text-primary underline" to={`/customers/${profile.canonicalId}`}>customer #{profile.canonicalId}</Link>.</p>
      <Button variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ targetId: profile.canonicalId, confirm: true, undo: true })}>Undo identity link</Button>
    </> : <>
      <Button variant="outline" onClick={() => setOpen(!open)}>{open ? "Hide contact matches" : "Find possible duplicates"}</Button>
      {open && matches.isPending && <p role="status">Checking matching contacts…</p>}
      {open && matches.data?.length === 0 && <p className="text-sm">No matching phone or email in the customer directory.</p>}
      {open && matches.data?.map((match) => <div key={match.id} className="flex items-center justify-between gap-2 text-sm">
        <span>{match.name} (#{match.id}) · {[match.phoneMatch && "matching phone", match.emailMatch && "matching email"].filter(Boolean).join(", ")}</span>
        <Button variant="outline" size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate({ targetId: match.id })}>Review</Button>
      </div>)}
      {open && <form className="flex items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        setReview(undefined);
        mutation.mutate({ targetId: Number(target) });
      }}><label className="grid gap-1 text-sm">Target customer ID<Input type="number" min={1} max={2147483647} required value={target} onChange={(e) => setTarget(e.target.value)} /></label><Button type="submit" variant="outline" disabled={mutation.isPending}>Review records</Button></form>}
      {review && <div className="space-y-2 rounded-lg border p-3">
        <div className="grid gap-4 sm:grid-cols-2">
          {review.data.profiles.map((record) => {
            const balance = review.data.balances.find(({ id }) => id === record.id);
            return <div key={record.id} className="space-y-1 text-sm">
              <strong>{record.name} (#{record.id})</strong>
              <p>{record.phone ?? "No phone"} · {record.email ?? "No email"}</p>
              <p>{record.sales} sales · {record.warranties} warranties · {record.shopperAccounts} shopper accounts</p>
              <p>Marketing consent {record.marketingOptIn ? "recorded" : "absent"} · Transactional opt-out {record.transactionalOptOut ? "recorded" : "absent"}</p>
              {balance && <p>Due {money(Math.round(balance.credit.outstanding * 100), currency)} · Credit {money(Math.round(balance.storeCredit * 100), currency)} · {balance.loyalty?.balance ?? 0} points</p>}
            </div>;
          })}
        </div>
        <p className="text-sm text-muted-foreground">Link activity from customer #{profile.id} to #{review.targetId}. The existing financial, loyalty, and consent records stay attached to their original profiles.</p>
        <Button disabled={mutation.isPending} onClick={() => mutation.mutate({ targetId: review.targetId, confirm: true })}>Confirm identity link</Button>
      </div>}
    </>}
    {(matches.error || mutation.error) && <p role="alert" className="text-sm text-destructive">{intelligenceError(matches.error ?? mutation.error)}</p>}
  </IntelligencePanel>;
}

function WooCommerceIdentity({ id }: { id: number }) {
  const [open, setOpen] = useState(false);
  type Link = { integrationId: number; name: string; externalId: string };
  const query = useIntelligence<{ stores: { id: number; name: string }[]; links: Link[] }>("/identity/" + id + "/woocommerce", undefined, open);
  const client = useQueryClient();
  const write = useMutation({
    mutationFn: (input: { integrationId: number; externalId: string; evidence: string | null }) =>
      intelligencePost("/identity/" + id + "/woocommerce", input),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  return <IntelligencePanel title="WooCommerce accounts">
    <Button variant="outline" onClick={() => setOpen(!open)}>{open ? "Hide account links" : "Review linked accounts"}</Button>
    {open && <>
      {query.data?.links.map((link) => <div className="flex items-center justify-between gap-2 text-sm" key={link.integrationId + ":" + link.externalId}>
        <span>{link.name} · account {link.externalId}</span>
        <Button variant="outline" size="sm" disabled={write.isPending} onClick={() => write.mutate({ integrationId: link.integrationId, externalId: link.externalId, evidence: null })}>Unlink</Button>
      </div>)}
      {query.data && !query.data.stores.length && <p className="text-sm text-muted-foreground">No connected WooCommerce stores.</p>}
      {(query.data?.stores.length ?? 0) > 0 && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        write.mutate({ integrationId: Number(data.get("store")), externalId: String(data.get("externalId")), evidence: String(data.get("evidence")) });
      }}>
        <label className="grid gap-1 text-sm">Connected WooCommerce store<select name="store" className="h-9 rounded-md border bg-background px-2">
          {query.data?.stores.map((store) => <option key={store.id} value={store.id}>{store.name}</option>)}
        </select></label>
        <label className="grid gap-1 text-sm">Verified WooCommerce account ID<Input name="externalId" inputMode="numeric" pattern="[1-9][0-9]{0,15}" required /></label>
        <label className="grid gap-1 text-sm">Verification reference<Input name="evidence" minLength={3} maxLength={240} required /></label>
        <Button type="submit" disabled={write.isPending}>Link verified account</Button>
      </form>}
      {(query.error || write.error) && <p role="alert" className="text-sm text-destructive">{intelligenceError(query.error ?? write.error)}</p>}
    </>}
  </IntelligencePanel>;
}

function Feedback({ id, entries }: { id: number; entries: NonNullable<Profile["feedback"]> }) {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: (data: object) => intelligencePost(`/profiles/${id}/feedback`, data),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  const transition = useMutation({
    mutationFn: (item: NonNullable<Profile["feedback"]>[number]) => setFeedbackStatus(id, item.id, item.status === "open" ? "resolved" : "open"),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    mutation.mutate({ category: data.get("category"), note: data.get("note"), rating: data.get("rating") ? Number(data.get("rating")) : undefined },
      { onSuccess: () => form.reset() });
  }
  return <IntelligencePanel title="Customer feedback">
    <form className="grid gap-2" onSubmit={submit}>
      <div className="flex gap-3">
        <label className="grid gap-1 text-sm">Category<select className="rounded-md border bg-background p-2" name="category"><option value="suggestion">Suggestion</option><option value="complaint">Complaint</option><option value="praise">Praise</option></select></label>
        <label className="grid gap-1 text-sm">Rating (optional)<Input name="rating" type="number" min={1} max={5} /></label>
      </div>
      <label className="grid gap-1 text-sm">Feedback<textarea name="note" className="rounded-md border bg-background p-2" required minLength={1} maxLength={1000} /></label>
      <Button type="submit" className="w-fit" disabled={mutation.isPending}>Record feedback</Button>
    </form>
    {(mutation.error || transition.error) && <p role="alert" className="text-destructive">{intelligenceError(mutation.error ?? transition.error)}</p>}
    {entries.map((entry) => <div key={entry.id} className="space-y-1 border-t pt-2 text-sm">
      <strong>{entry.category} · {entry.status} {entry.rating && `· ${entry.rating}/5`}</strong>
      <p className="whitespace-pre-wrap break-words">{entry.note}</p>
      <div className="flex items-center justify-between gap-2"><small>{entry.createdAt.slice(0, 10)}</small>
        <Button variant="outline" size="sm" disabled={transition.isPending} onClick={() => transition.mutate(entry)}>{entry.status === "open" ? "Resolve feedback" : "Reopen feedback"}</Button>
      </div>
    </div>)}
  </IntelligencePanel>;
}

function MarketingPreference({ customer }: { customer: Profile["customer"] }) {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: (values: { preferred: string | null; suppressed: boolean }) => saveMarketingPreference(customer.id, values),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });
  return <IntelligencePanel title="Marketing preferences">
    <p className="text-sm">Marketing consent {customer.marketingOptIn ? "recorded" : "absent"}.</p>
    <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      mutation.mutate({ preferred: String(data.get("channel") ?? "") || null, suppressed: data.has("suppressed") });
    }}>
      <label className="grid gap-1 text-sm">Preferred channel<select name="channel" defaultValue={customer.preferredChannel ?? ""} className="h-9 rounded-md border bg-background px-2">
        <option value="">Any eligible channel</option><option value="email">Email</option><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option>
      </select></label>
      <label className="flex h-9 items-center gap-2 text-sm"><input type="checkbox" name="suppressed" defaultChecked={customer.marketingSuppressed} />Suppress campaigns</label>
      <Button type="submit" disabled={mutation.isPending}>Save preferences</Button>
    </form>
    {mutation.isSuccess && <p role="status" className="text-sm">Marketing preferences saved.</p>}
    {mutation.error && <p role="alert" className="text-sm text-destructive">{intelligenceError(mutation.error)}</p>}
  </IntelligencePanel>;
}

export function CustomerProfilePage() {
  const id = Number(useParams().id);
  const { permissions, hasPermission } = usePermissions();
  const [offset, setOffset] = useState(0);
  const [scope, setScope] = useState("location");
  const profile = useIntelligence<Profile>(`/profiles/${id}`, { offset, scope }, Number.isInteger(id) && id > 0);
  const data = profile.data;
  const client = useQueryClient();
  const prediction = useMutation({
    mutationFn: () => intelligencePost("/profiles/" + id + "/predictions"),
    onSuccess: () => client.invalidateQueries({ queryKey: ["customer-intelligence"] }),
  });

  return <main className="mx-auto w-full max-w-6xl space-y-5 p-4 md:p-6">
    <nav className="flex gap-4 text-sm"><Link className="text-primary underline" to="/customer">Customers</Link><Link className="text-primary underline" to="/customer/intelligence">Customer intelligence</Link></nav>
    {profile.isPending && <p role="status">{id > 0 ? "Loading customer profile…" : "Invalid customer ID."}</p>}
    {profile.error && <p role="alert" className="text-destructive">{intelligenceError(profile.error)}</p>}
    {data && <>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1"><h1 className="text-2xl font-semibold">{data.customer.name}</h1>
          <p className="text-sm text-muted-foreground">#{data.customer.id}{data.customer.group && ` · ${data.customer.group}`}{data.customer.createdAt && ` · Registered ${data.customer.createdAt.slice(0, 10)}`}</p>
          <p className="text-sm">{[data.customer.phone, data.customer.email, data.customer.address].filter(Boolean).join(" · ")}</p>
        </div>
        <label className="grid gap-1 text-sm">Purchase scope<select className="rounded-md border bg-background p-2" value={scope} onChange={(e) => { setScope(e.target.value); setOffset(0); }}><option value="location">Active location</option><option value="assigned">All accessible locations</option></select></label>
      </header>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <ProfileMetric name="Lifetime net sales" value={money(data.stats.netSales, data.currency)} />
        <ProfileMetric name="Completed purchases" value={data.stats.purchases} />
        <ProfileMetric name="Average order" value={money(data.stats.averageOrder, data.currency)} />
        <ProfileMetric name="Days since last purchase" value={data.stats.recency ?? "—"} />
        {hasPermission("reports.profit.view") && <ProfileMetric name="Recorded gross profit" value={money(data.stats.grossProfit, data.currency)} />}
        {data.credit && <ProfileMetric name="Business-wide outstanding" value={money(Math.round(data.credit.outstanding * 100), data.currency)} />}
        {data.loyalty && <ProfileMetric name="Available loyalty points" value={data.loyalty.balance} />}
        <ProfileMetric name="Refund rate" value={percent(data.stats.refundRate)} />
      </div>
      {hasPermission("reports.profit.view") && data.stats.grossProfit === null && <p className="text-sm text-muted-foreground">Recorded profit is unavailable for this scope because historical cost coverage is incomplete.</p>}
      <div className="grid gap-4 md:grid-cols-2">
        <IntelligencePanel title="Purchase behavior">
          <dl className="space-y-1 text-sm">
            <div>First purchase · {data.stats.first ?? "—"}</div><div>Last purchase · {data.stats.last ?? "—"}</div>
            <div>Median interval · {data.stats.medianInterval ?? "—"} days</div>
            <div>Next expected window · {data.stats.window ? `${data.stats.window.from} through ${data.stats.window.to} (${data.stats.window.observations} observed intervals)` : "Insufficient repeat history"}</div>
            <div>90-day revenue estimate · {money(data.stats.next90DayRevenue, data.currency)}</div>
            <div>Recommended follow-up · {data.stats.recommendation ?? "—"}</div>
          </dl>
        </IntelligencePanel>
        <IntelligencePanel title="Channels and recent activity">
          {data.byChannel.map((row) => <div key={row.channel} className="flex justify-between text-sm"><span>{channels[row.channel]}</span><span>{row.purchases} purchases · {money(row.netSales, data.currency)}</span></div>)}
          <p className="text-sm text-muted-foreground">{data.windows.map((item) => `${item.days}d: ${item.purchases}`).join(" · ")}</p>
        </IntelligencePanel>
      </div>
      <IntelligencePanel title="Saved forecasts at this location">
        {scope === "location" && data.stats.window && hasPermission("customers.intelligence.segments") &&
          <Button variant="outline" size="sm" disabled={prediction.isPending} onClick={() => prediction.mutate()}>Save current forecast</Button>}
        {prediction.error && <p role="alert" className="text-sm text-destructive">{intelligenceError(prediction.error)}</p>}
        {data.predictions.length ? <ul className="divide-y text-sm">{data.predictions.map((item) => <li key={item.id} className="space-y-1 py-2">
          <p>{item.asOf} · Predicted {item.from} through {item.to} · {item.status}{item.actual && ` (${item.actual})`}</p>
          {item.revenue90d !== null && <p>90-day forecast {money(item.revenue90d, data.currency)} · Observed {money(item.actualRevenue90d, data.currency)}</p>}
        </li>)}</ul> : <p className="text-sm text-muted-foreground">No saved forecasts for this location.</p>}
      </IntelligencePanel>
      {data.loyalty && <IntelligencePanel title="Loyalty program">
        <p className="text-sm">Tier {data.loyalty.tier?.name ?? "Unassigned"} · {data.loyalty.lifetimeEarned} earned · {data.loyalty.lifetimeRedeemed} redeemed · {data.loyalty.expiringSoon} expiring soon</p>
      </IntelligencePanel>}
      <IntelligencePanel title="Purchase activity">
        {data.history.length ? <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th>Date</th><th>Sale</th><th>Channel</th><th>Net merchandise</th><th>Refunds</th></tr></thead><tbody className="divide-y">
          {data.history.map((sale) => <tr key={sale.id}><td className="py-2">{sale.day}</td><td>#{sale.id}</td><td>{channels[sale.channel]}</td><td>{money(sale.gross - sale.refund, data.currency)}</td><td>{money(sale.refund, data.currency)}</td></tr>)}
        </tbody></table></div> : <p className="text-sm text-muted-foreground">No purchase activity in this scope.</p>}
        <div className="flex gap-2"><Button variant="outline" size="sm" disabled={!offset} onClick={() => setOffset(offset - 50)}>Previous</Button><Button variant="outline" size="sm" disabled={offset + 50 >= data.totalHistory} onClick={() => setOffset(offset + 50)}>Next</Button></div>
      </IntelligencePanel>
      {data.paymentEvidence && <IntelligencePanel title="Payment history at this location">
        <p className="text-sm">{data.paymentEvidence.overdueInvoices} overdue of {data.paymentEvidence.datedInvoices} dated invoices · {money(data.paymentEvidence.overdueBalance, data.currency)} overdue</p>
        <p className="text-sm">Median time to first posted collection · {data.paymentEvidence.medianDaysToFirstCollection ?? "—"} days across {data.paymentEvidence.postedCollections} invoices</p>
        {hasPermission("finance.overview.view") && <Link className="text-sm text-primary underline" to="/finance/forecasts">Open cash flow forecasts</Link>}
      </IntelligencePanel>}
      <IntelligencePanel title="Recent activity at this location">
        {data.activity.length ? <ul className="divide-y text-sm">{data.activity.map((event) => <li className="flex justify-between py-2" key={event.type + event.id}><span>{event.type} · Sale #{event.saleId}</span><time dateTime={event.at}>{event.at.slice(0, 10)}</time></li>)}</ul> : <p className="text-sm text-muted-foreground">No recent purchases or refunds.</p>}
      </IntelligencePanel>
      <IntelligencePanel title="Buy again at this location">
        {data.products.length ? data.products.map((product) => <p className="text-sm" key={product.variantId}>{product.name} {product.sku && `· ${product.sku}`} · Bought in {product.purchases} recent {product.purchases === 1 ? "purchase" : "purchases"}</p>) : <p className="text-sm text-muted-foreground">No recent purchases are eligible for a buy-again suggestion.</p>}
      </IntelligencePanel>
      <div className="grid gap-4 md:grid-cols-2">
        {data.warranties && <IntelligencePanel title="Warranties at this location">{data.warranties.length ? data.warranties.map((warranty) => <p key={warranty.id} className="text-sm">#{warranty.id} · {warranty.status} · Expires {warranty.expiryDate}</p>) : <p className="text-sm">No warranty records.</p>}</IntelligencePanel>}
        {data.requests && <IntelligencePanel title="Product requests at this location">{data.requests.length ? data.requests.map((request) => <p key={request.id} className="text-sm">{request.name} · {request.status} · {request.createdAt.slice(0, 10)}</p>) : <p className="text-sm">No product requests.</p>}</IntelligencePanel>}
      </div>
      {hasPermission("promotions.manage") && <OfferAudience key={data.customer.id} customerId={data.customer.id} />}
      {data.feedback && <Feedback id={data.customer.id} entries={data.feedback} />}
      {hasPermission("customers.edit") && <MarketingPreference key={"marketing-" + data.customer.id} customer={data.customer} />}
      {permissions.includes("*") && <AcquisitionEvidence key={"acquisition-" + data.customer.id} customerId={data.customer.id} />}
      {permissions.includes("*") && <WooCommerceIdentity key={"woo-" + data.customer.id} id={data.customer.id} />}
      {permissions.includes("*") && <IdentityReview key={data.customer.id} profile={data.customer} currency={data.currency} />}
    </>}
  </main>;
}

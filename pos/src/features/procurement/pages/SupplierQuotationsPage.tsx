import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { Button, buttonVariants } from "@/components/ui/button";
import { PurchaseDetailsDrawer } from "@/features/purchases/components/details/PurchaseDetailsDrawer";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { quotationApi, type Offer, type QuotedTerms, type RfqDetail } from "../api/supplierQuotation.api";
import { RequestForm, RevisionForm } from "../components/SupplierQuotationForms";

const root = "/procurement/quotation-requests";
const labels: Record<Offer["status"], string> = {
  draft: "Draft", requested: "Requested", received: "Received", under_review: "Under review",
  accepted: "Accepted", rejected: "Rejected", expired: "Expired", converted: "Converted",
};
const money = (amount: number, currency: string) =>
  new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);

function QuoteTerms({ terms, currency }: { terms: QuotedTerms; currency: string }) {
  return <div className="space-y-2 text-sm">
    <p><strong>{terms.reference}</strong> · Quoted {terms.quotedOn} · Valid through {terms.validThrough}</p>
    <p>Expected delivery {terms.expectedDeliveryDate ?? "Unspecified"} · Payment {terms.paymentTerms ?? "Unspecified"}</p>
    <div className="overflow-x-auto">
      <table className="w-full text-left">
        <thead><tr><th>Variant</th><th className="p-2">Quoted quantity</th><th className="p-2">Base quantity</th><th className="p-2">Applied price</th><th className="p-2">Discount</th><th className="p-2">Tax</th></tr></thead>
        <tbody>{terms.items.map((item) => <tr key={item.variantId} className="border-t">
          <td className="py-2">{item.label}
            {item.tiers.length > 0 && <div className="text-xs text-muted-foreground">
              Base offer {money(item.unitPrice, currency)} · Tiers {item.tiers.map((tier) => `${tier.minimumQuantity}+ at ${money(tier.unitPrice, currency)}`).join(", ")}
            </div>}
          </td>
          <td className="p-2">{item.quantity} {item.unitName}</td><td className="p-2">{item.baseQuantity}</td>
          <td className="p-2">{money(item.appliedUnitPrice, currency)}</td><td className="p-2">{money(item.discount, currency)}</td>
          <td className="p-2">{money(item.tax, currency)} ({money(item.recoverableTax, currency)} recoverable)</td>
        </tr>)}</tbody>
      </table>
    </div>
    <p>Freight {money(terms.shipping, currency)} · Order discount {money(terms.orderDiscount, currency)} · Order tax {money(terms.orderTax, currency)} ({money(terms.recoverableOrderTax, currency)} recoverable)</p>
    {terms.notes && <p className="whitespace-pre-wrap">{terms.notes}</p>}
    {terms.documentUrl && <a className="text-primary underline" href={terms.documentUrl} target="_blank" rel="noreferrer">Supporting document</a>}
  </div>;
}

function OfferCard({ offer, detail, scope, canCreate, canEdit, canContact, refresh, showPurchase }: {
  offer: Offer; detail: RfqDetail; scope: string; canCreate: boolean; canEdit: boolean; canContact: boolean;
  refresh: () => Promise<void>; showPurchase: (id: number) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyPages, setHistoryPages] = useState<number[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [review, setReview] = useState<Awaited<ReturnType<typeof quotationApi.prepare>> | null>(null);
  const [whatsApp, setWhatsApp] = useState<{ id: number; url: string } | null>(null);
  const queryClient = useQueryClient();
  const history = useQuery({
    queryKey: ["rfq", scope, "history", offer.id, historyPages.at(-1)],
    queryFn: () => quotationApi.history(offer.id, historyPages.at(-1)), enabled: historyOpen,
  });
  const { request, today, currencyChanged } = detail;
  const current = Boolean(offer.terms && offer.terms.validThrough >= today && !currencyChanged);
  const canDecide = canEdit && current && (offer.status === "received" || offer.status === "under_review");
  const score = offer.scorecard?.score;
  const reviewed = review && review.version === offer.version && offer.status === "accepted" && current;

  async function reload() {
    await Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: ["rfq", scope, "history", offer.id] })]);
  }

  async function act(task: () => Promise<void>) {
    setPending(true);
    setError("");
    setMessage("");
    try {
      await task();
      await reload();
    } catch (error) {
      setError(getErrorMessage(error));
    } finally {
      setPending(false);
    }
  }

  function sendEmail(resend: boolean) {
    void act(async () => {
      const reply = await quotationApi.contact(offer.id, "email", resend);
      setMessage(reply.status === "sent" ? "Email accepted by the provider." : "Email attempt failed. Check the supplier contact and email setup.");
      setHistoryOpen(true);
    });
  }

  function confirmWhatsApp(id: number) {
    void act(async () => {
      await quotationApi.confirm(offer.id, id);
      setWhatsApp(null);
      setMessage("WhatsApp send confirmed by you.");
    });
  }

  return <article className="space-y-3 rounded-lg border bg-card p-4">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">{offer.supplierName}</h3>
      <span className="rounded-full bg-muted px-2 py-1 text-xs">{labels[offer.status]}{offer.version > 0 ? ` · v${offer.version}` : ""}</span>
    </header>
    {offer.summary && <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      <span>Payable <strong>{money(offer.summary.payable, request.currency)}</strong></span>
      <span>Estimated landed cost <strong>{money(offer.summary.estimatedLandedCost, request.currency)}</strong></span>
      {!offer.summary.basketMatches && <span className="text-muted-foreground">Different basket or base quantities</span>}
    </div>}
    <p className="text-sm text-muted-foreground">
      {score?.score != null ? `Saved score ${score.score}/100 · ${score.confidence} · ${score.coverage}% coverage · ${offer.scorecard?.capturedOn}`
        : "No scored snapshot for this location."}{" "}
      <Link to={`/procurement/suppliers/${offer.supplierId}`} className="text-primary underline">Supplier profile</Link>
    </p>
    {offer.terms && <QuoteTerms terms={offer.terms} currency={request.currency} />}
    {message && <p role="status" className="text-sm">{message}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(() => quotationApi.download(offer.id))}>RFQ PDF</Button>
      {canContact && !offer.version && <>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => sendEmail(false)}>Send RFQ email</Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(async () => {
          const prepared = await quotationApi.contact(offer.id, "whatsapp", false);
          if (prepared.url) setWhatsApp({ id: prepared.id, url: prepared.url });
        })}>Prepare WhatsApp</Button>
      </>}
      {canEdit && offer.canRevise && !editing &&
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>{offer.version ? "Record revision" : "Record quote"}</Button>}
      {canDecide && offer.status === "received" &&
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(async () => {
          await quotationApi.decide(offer.id, offer.version, "under_review");
        })}>Mark under review</Button>}
      {canDecide && <Button size="sm" disabled={pending} onClick={() => void act(async () => {
        await quotationApi.decide(offer.id, offer.version, "accepted");
      })}>Accept quote</Button>}
      {canEdit && ["received", "under_review", "accepted", "expired"].includes(offer.status) &&
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(async () => {
          await quotationApi.decide(offer.id, offer.version, "rejected");
          setReview(null);
        })}>Reject quote</Button>}
      {canCreate && offer.status === "accepted" && current && !reviewed &&
        <Button size="sm" disabled={pending} onClick={() => void act(async () => {
          setReview(await quotationApi.prepare(offer.id, offer.version));
        })}>{offer.draftPreparedAt ? "Review purchase draft" : "Prepare purchase draft"}</Button>}
      {offer.purchaseId !== null && <Button size="sm" variant="outline" onClick={() => showPurchase(offer.purchaseId!)}>View purchase order</Button>}
      <Button size="sm" variant="ghost" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>History</Button>
    </div>
    {whatsApp && <div className="flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm">
      <a className="text-primary underline" href={whatsApp.url} target="_blank" rel="noreferrer">Open WhatsApp message</a>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => confirmWhatsApp(whatsApp.id)}>I sent the message</Button>
    </div>}
    {editing && <RevisionForm key={offer.version} offer={offer} items={request.items} currency={request.currency} today={today}
      onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); void reload(); }} />}
    {reviewed && <section className="space-y-2 rounded-md border bg-muted/20 p-3">
      <h4 className="font-semibold">Purchase draft from quote v{review.version}</h4>
      <QuoteTerms terms={review.terms} currency={request.currency} />
      <p className="text-sm">Payable {money(review.total, request.currency)}. Approval creates an unpaid, unreceived purchase order.</p>
      {canCreate && canEdit && <Button size="sm" disabled={pending} onClick={() => void act(async () => {
        const result = await quotationApi.approve(offer.id, review.version);
        setReview(null);
        setMessage(`Purchase order ${result.purchase.purchaseOrderNumber} created.`);
        await queryClient.invalidateQueries({ queryKey: ["purchases"] });
        showPurchase(result.purchase.id);
      })}>Approve and create purchase order</Button>}
    </section>}
    {historyOpen && <section className="space-y-2 rounded-md border p-3 text-sm">
      <h4 className="font-semibold">Quotation history</h4>
      {history.isPending && <p>Loading history…</p>}
      {history.isError && <p role="alert">{getErrorMessage(history.error)}</p>}
      {history.data?.versions.length === 0 && <p>No recorded versions.</p>}
      {history.data?.versions.map((entry) => <details key={entry.version} className="rounded border p-2">
        <summary>Version {entry.version} · {new Date(entry.createdAt).toLocaleString()}</summary>
        <QuoteTerms terms={entry.terms} currency={request.currency} />
      </details>)}
      <div className="flex gap-2">
        {historyPages.length > 0 && <Button size="sm" variant="outline" onClick={() => setHistoryPages(historyPages.slice(0, -1))}>Newer revisions</Button>}
        {history.data?.versions.length === 20 && <Button size="sm" variant="outline"
          onClick={() => setHistoryPages([...historyPages, history.data!.versions.at(-1)!.version])}>Older revisions</Button>}
      </div>
      <h4 className="pt-1 font-semibold">Recent communications</h4>
      {history.data?.messages.length === 0 && <p>No communication records.</p>}
      {history.data?.messages.map((entry) => <details key={entry.id} className="rounded border p-2">
        <summary>{entry.channel === "whatsapp" ? "WhatsApp" : "Email"} · {entry.status} · {new Date(entry.createdAt).toLocaleString()}</summary>
        <p>{entry.recipient}</p><pre className="whitespace-pre-wrap font-sans">{entry.message}</pre>
        {canContact && entry.channel === "whatsapp" && entry.status === "prepared" &&
          <Button size="sm" variant="outline" disabled={pending} onClick={() => confirmWhatsApp(entry.id)}>I sent the message</Button>}
      </details>)}
      {canContact && !offer.version && history.data?.messages.some((entry) => entry.channel === "email") &&
        <Button size="sm" variant="outline" disabled={pending} onClick={() => sendEmail(true)}>Resend RFQ email</Button>}
    </section>}
  </article>;
}

function RequestDetail({ id, scope, canCreate, canEdit, canContact }: {
  id: number; scope: string; canCreate: boolean; canEdit: boolean; canContact: boolean;
}) {
  const [purchaseId, setPurchaseId] = useState<number | null>(null);
  const queryClient = useQueryClient();
  const key = ["rfq", scope, "detail", id];
  const result = useQuery({ queryKey: key, queryFn: () => quotationApi.detail(id) });
  if (result.isPending) return <p>Loading quotation request…</p>;
  if (result.isError) return <p role="alert">{getErrorMessage(result.error)}</p>;
  const detail = result.data;
  const { request } = detail;
  const comparison = detail.comparison.map((offerId) => detail.offers.find((offer) => offer.id === offerId)!);
  return <>
    <section className="space-y-2 rounded-lg border bg-card p-4">
      <div className="text-sm text-muted-foreground">RFQ #{request.id} · {request.currency}</div>
      <h2 className="text-lg font-semibold">{request.title}</h2>
      {request.notes && <p className="whitespace-pre-wrap text-sm">{request.notes}</p>}
      <ul className="grid gap-1 text-sm sm:grid-cols-2">{request.items.map((item) =>
        <li key={item.variantId}>{item.label} · {item.quantity} {item.baseUnit}</li>)}</ul>
      {detail.currencyChanged && <p role="alert" className="text-sm text-destructive">The business currency has changed since this request was created.</p>}
    </section>
    <section className="space-y-2 rounded-lg border bg-card p-4">
      <h2 className="font-semibold">Comparable supplier quotes</h2>
      <p className="text-sm text-muted-foreground">Current offers for the same variants and base quantities, ranked by estimated landed cost.</p>
      {!comparison.length ? <p className="text-sm">No current comparable quotes.</p> :
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead><tr><th>Supplier</th><th className="p-2">Estimated landed</th><th className="p-2">Expected delivery</th><th className="p-2">Payment terms</th><th className="p-2">Valid through</th><th className="p-2">Saved score</th></tr></thead>
          <tbody>{comparison.map((offer) => <tr key={offer.id} className="border-t">
            <td>{offer.supplierName}</td><td className="p-2">{money(offer.summary!.estimatedLandedCost, request.currency)}</td>
            <td className="p-2">{offer.terms?.expectedDeliveryDate ?? "Unspecified"}</td><td className="p-2">{offer.terms?.paymentTerms ?? "Unspecified"}</td>
            <td className="p-2">{offer.terms?.validThrough}</td><td className="p-2">{offer.scorecard?.score?.score ?? "Unavailable"}</td>
          </tr>)}</tbody>
        </table></div>}
    </section>
    <section className="space-y-3">
      <h2 className="font-semibold">Supplier responses</h2>
      {detail.offers.map((offer) => <OfferCard key={offer.id} offer={offer} detail={detail} scope={scope}
        canCreate={canCreate} canEdit={canEdit} canContact={canContact} showPurchase={setPurchaseId}
        refresh={() => queryClient.invalidateQueries({ queryKey: key })} />)}
    </section>
    {purchaseId !== null && <PurchaseDetailsDrawer purchaseId={purchaseId} open onOpenChange={(open) => { if (!open) setPurchaseId(null); }} />}
  </>;
}

function QuotationWorkspace({ scope, requestId }: { scope: string; requestId: number | null }) {
  const permissions = useSessionStore((state) => state.permissions);
  const can = (permission: string) => permissions.includes("*") || permissions.includes(permission);
  const canCreate = can("purchases.create");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [pages, setPages] = useState<number[]>([]);
  const list = useQuery({
    queryKey: ["rfq", scope, "list", pages.at(-1)], queryFn: () => quotationApi.list(pages.at(-1)), enabled: requestId === null,
  });
  return <main className="mx-auto max-w-6xl space-y-4 p-4 sm:p-6">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-2xl font-semibold">Supplier Quotations</h1>
      {requestId !== null ? <Link className={buttonVariants({ variant: "outline" })} to={root}>All requests</Link> :
        canCreate && !creating && <Button onClick={() => setCreating(true)}>New quotation request</Button>}
    </div>
    {creating && requestId === null && <RequestForm scope={scope} onCancel={() => setCreating(false)} onCreated={(id) => {
      setCreating(false);
      void queryClient.invalidateQueries({ queryKey: ["rfq", scope, "list"] });
      void navigate(`${root}/${id}`);
    }} />}
    {requestId === null ? <section className="space-y-2">
      {list.isPending && <p>Loading quotation requests…</p>}
      {list.isError && <p role="alert">{getErrorMessage(list.error)}</p>}
      {list.data?.length === 0 && <p className="text-sm text-muted-foreground">No quotation requests at this location.</p>}
      {list.data?.map((row) => <Link className="flex flex-wrap justify-between gap-2 rounded-lg border bg-card p-4 hover:bg-muted" key={row.id} to={`${root}/${row.id}`}>
        <span className="font-medium">{row.title}</span>
        <span className="text-sm text-muted-foreground">RFQ #{row.id} · {new Date(row.createdAt).toLocaleDateString()}</span>
      </Link>)}
      {pages.length > 0 && <Button variant="outline" onClick={() => setPages(pages.slice(0, -1))}>Newer requests</Button>}
      {list.data?.length === 25 && <Button className="ml-2" variant="outline" onClick={() => setPages([...pages, list.data!.at(-1)!.id])}>Older requests</Button>}
    </section> : <RequestDetail key={requestId} id={requestId} scope={scope} canCreate={canCreate}
      canEdit={can("purchases.edit")} canContact={can("purchases.communicate")} />}
  </main>;
}

export function SupplierQuotationsPage() {
  const { requestId } = useParams();
  const business = useSessionStore((state) => state.businessId);
  const location = useSessionStore((state) => state.activeLocationId);
  const scope = `${business}:${location}`;
  return <QuotationWorkspace key={scope} scope={scope} requestId={requestId ? Number(requestId) : null} />;
}

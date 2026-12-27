import {blankReceiptSearch,receiptQuery,refundFilters,currentDocument} from "@ezpos/pos-core";
import { useEffect, useRef, useState } from "react";
import { isAxiosError } from "axios";
import { basketLine, type QuotationExtras, type BasketPricing, mayConvert, quoteCapabilities, type ReceiptPage, type CounterReceiptDetail } from "@ezpos/pos-core";
import QRCode from "qrcode";
import { gatewayMethods, paymentOpen, verifiedPortion, type GatewayMethod, type VerifiedQuotation } from "@ezpos/pos-core";
import { matchesContext, type HoldContext, quoteMethods, quotationSplit, type QuoteMethod, matchesHold, quoteActions, type QuoteAction, type BasketMenu, type BasketResult, type BasketReview, type BranchQuoteDetail } from "@ezpos/pos-core";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { resumeHeldItems, useCartStore } from "../../stores/useCartStore";

const request = async <T,>(body: unknown) =>
  (await api.post<{data:T}>("/auth/device/baskets",body)).data.data;
function PaymentCode({value}:{value:string}) {
  const [src,setSrc]=useState("");
  useEffect(()=>{
    let active=true;
    setSrc("");
    void QRCode.toDataURL(value,{width:300,margin:4}).then(image=>{if(active)setSrc(image);})
      .catch(()=>{if(active)setSrc("error");});
    return ()=>{active=false;};
  },[value]);
  return src==="error"?<p>Code unavailable. Check the original payment.</p>:
    src?<img className="mx-auto" src={src} alt="Customer payment QR"/>:null;
}

import { useHotkeyAction } from "../../hotkeys/hotkeyBus";

type Props = {
  blocked: boolean;
  customerId: number|null;
  pricing: BasketPricing;
  unsupported: boolean;
  extras: QuotationExtras;
  restore: (pricing:BasketPricing & HoldContext)=>void;
  reset: () => void;
};
export function BasketDialog({blocked,customerId,pricing,extras,unsupported,restore,reset}:Props) {
  const [open,setOpen] = useState(false);
  const [busy,setBusy] = useState(false);
  const lock = useRef(false);
  const [error,setError] = useState("");
  const [menu,setMenu] = useState<BasketMenu>();
  const [waiting,setWaiting] = useState<BasketResult|null>(null);
  const [detail,setDetail] = useState<BranchQuoteDetail>();
  const [confirming,setConfirming]=useState(false);
  const [gateway,setGateway]=useState<GatewayMethod>();
  const gatewayLabel={card:"Card",bangla_qr:"Bangla QR"};
  const [method,setMethod]=useState<QuoteMethod>();
  const [cash,setCash]=useState("");
  const portion=gateway && detail && verifiedPortion(detail.total,cash,gateway,menu?.gateways);
  const split=method && detail && quotationSplit(detail.total,cash,method,menu?.methods);
  const labels={due:"Customer due",store_credit:"Store credit",loyalty_points:"Loyalty points"};
  const [history,setHistory]=useState<ReceiptPage>();
  const [receipt,setReceipt]=useState<CounterReceiptDetail>();
  const [filters,setFilters]=useState(blankReceiptSearch);
  const [submitted,setSubmitted]=useState(blankReceiptSearch);
  const [change,setChange] = useState<QuoteAction>();
  const [review,setReview] = useState<BasketReview>();
  const [name,setName] = useState("");
  const [notes,setNotes] = useState("");
  const [search,setSearch] = useState("");
  const cart = useCartStore(s=>s.cart);
  const items=cart.map(i=>basketLine(i.variants[0]?.id??0,i));
  const capable=window.ezposDesktop?.advanced?{advanced:true,handoff:true,packs:true}:{};
  const packed=items.some(i=>i.uomConversionId);
  const fees=!!(extras.delivery || extras.charges?.length);
  const basic=!unsupported && (!packed || capable.packs) && !cart.some(i=>i.markdownId || i.priceOverride?.clearance) &&
    (capable.advanced || !(fees || items.some(i=>i.priceOverride || i.batchId || i.serialNumbers)));
  const offer={...(packed && {packs:true}),items,customerId,notes,...pricing,...extras};

  async function run(work:()=>Promise<void>) {
    if (lock.current || blocked) return;
    lock.current=true;
    setBusy(true);
    setError("");
    try { await work(); }
    catch(e) {
      setError(isAxiosError(e) ? e.response?.data?.message || "Reconnect and refresh to check the last request." :
        e instanceof Error ? e.message : "Refresh and check the last request.");
    } finally { setBusy(false); lock.current=false; }
  }
  function load(query:string) {
    void run(async()=>{
      setMenu(undefined);
      setReview(undefined);
      const next=await request<BasketMenu>({action:"menu",verified:true,search:query,...capable});
      setMenu(next);
      setWaiting(next.waiting);
    });
  }
  function lookup(more=false) {
    void run(async()=>{
      const query=more?submitted:filters;
      // The server only sets more on a full 20-row page.
      const before=more && history ? history.items[history.items.length-1]!.id : undefined;
      const page=await request<ReceiptPage>(receiptQuery(query,before));
      setSubmitted(query);
      setHistory({...page,items:more && history?[...history.items,...page.items]:page.items});
    });
  }
  const [notice,setNotice]=useState("");
  function output(doc:CounterReceiptDetail|BranchQuoteDetail,mode:"print"|"copy") {
    setNotice("");
    void run(async()=>{
      const body=await currentDocument(request,doc);
      await window.ezposDesktop!.counterDocument(mode,body);
      setNotice(mode==="print"?"Sent to the selected printer.":"Document copied.");
    });
  }
  function actions(doc:CounterReceiptDetail|BranchQuoteDetail) {
    const label="invoice" in doc?"receipt":"quotation";
    return <>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={()=>output(doc,"print")}>Print {label}</Button>
        <Button type="button" variant="outline" onClick={()=>output(doc,"copy")}>Copy {label}</Button>
        {"invoice" in doc && doc.linkAvailable && <Button type="button" variant="outline" onClick={()=>{
          if(!window.confirm("Anyone with the link can view this receipt for 24 hours. Copy a public link?")) return;
          setNotice("");
          void run(async()=>{
            const link=await request<{url:string}>({action:"receiptLink",id:doc.id});
            await window.ezposDesktop!.counterDocument("copy",link.url);
            setNotice("Receipt link copied. Expires in 24 hours.");
          });
        }}>Copy public link</Button>}
      </div>
      {notice && <p role="status">{notice}</p>}
    </>;
  }
  function copy(id:number) {
    void run(async()=>setReceipt(await request<CounterReceiptDetail>({action:"receipt",id})));
  }
  function write(body:{action:BasketResult["action"]} & Record<string,unknown>) {
    void run(async()=>{
      if ((body.action==="convert" || body.action==="verified") && useCartStore.getState().cart.length) throw Error("Finish the current basket first.");
      setGateway(undefined);setConfirming(false);setMethod(undefined);setCash("");
      const key=crypto.randomUUID();
      setDetail(undefined);
      setChange(undefined);
      setMenu(undefined);
      const result=await request<BasketResult>({...body,key});
      if (result.key!==key || body.action!==result.action) throw Error("Refresh to check the original request.");
      setWaiting(result);
    });
  }
  function accept(result:BasketResult) {
    void run(async()=>{
      const store=useCartStore.getState();
      if (result.action==="retrieve") {
        if (store.cart.length) throw Error("Finish or clear the active basket first.");
        const {lines,missing}=await resumeHeldItems(result.items);
        if(lines.some((line,index)=>{
          const saved=result.items[index];
          return saved?.uomConversionId && (line.uomConversionId!==saved.uomConversionId || line.conversionFactor!==saved.conversionFactor);
        })) throw Error("The package has changed. Check the catalog before opening this hold.");
        if (missing.length || lines.length!==result.items.length || useCartStore.getState().cart.length)
          throw Error("Check the catalog and retry. The retrieved basket is still saved.");
        await store.addHoldItemsToCart(lines.map((line,index)=>{
          const saved=result.items[index]!;
          return {...line,...(saved.priceOverride && {priceOverride:saved.priceOverride}),
            ...(saved.batch && {batchNumber:saved.batch})};
        }), async () => {
          await request({action:"ack",key:result.key});
          reset();
        });
        restore(result);
      } else {
        await request({action:"ack",key:result.key});
        if ((result.action==="convert" || (result.action==="verified" && result.status==="completed")) && !useCartStore.getState().cart.length) reset();
        if (result.action==="hold" && basic && matchesContext(customerId,extras,result) && cart===useCartStore.getState().cart && matchesHold(items,result.items,pricing,result))
          reset();
      }
      setWaiting(null);
      setOpen(false);
    });
  }
  function openBaskets(){
      if(blocked || open || lock.current) return;
      setName("");setNotes("");setSearch("");setDetail(undefined);setWaiting(null);setChange(undefined);
      setGateway(undefined);setConfirming(false);setMethod(undefined);setCash("");setReceipt(undefined);setHistory(undefined);setFilters(blankReceiptSearch);setNotice("");
      setOpen(true);load("");
  }
  useHotkeyAction("hold-sale",openBaskets);
  useHotkeyAction("retrieve-held",openBaskets);
  return <>
    <Button type="button" size="sm" variant="outline" disabled={blocked} aria-keyshortcuts="F2 F3" onClick={openBaskets}>Holds and quotations</Button>
    <Dialog open={open} onOpenChange={next=>{if (!lock.current) setOpen(next);}}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Holds and quotations</DialogTitle>
          <DialogDescription>Saving a draft or hold takes no payment. Confirm a sale only once.</DialogDescription>
        </DialogHeader>
        {busy && <p role="status">Checking register…</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <fieldset className="grid min-w-0 gap-3" disabled={busy||blocked}>
          {waiting?.action==="verified" ? <>
            <strong>{waiting.quoteNumber} · {gatewayLabel[waiting.method]} · {waiting.status}</strong>
            <p>Cash {waiting.cash.toFixed(2)} · {gatewayLabel[waiting.method]} {waiting.balance.toFixed(2)}</p>
            {waiting.code && <PaymentCode value={waiting.code}/>}
            {waiting.invoice && <strong>Paid · {waiting.invoice} · {waiting.total.toFixed(2)}</strong>}
            <p className="break-all text-sm">{waiting.transactionId}</p>
            {paymentOpen(waiting) ? <>
              <p>{waiting.status==="review"?"Manager review required.":"Wait for provider confirmation."} Do not collect payment again.</p>
              <Button type="button" onClick={()=>run(async()=>{
                const next=await request<VerifiedQuotation>({action:"checkPayment",key:waiting.key});
                if(next.key!==waiting.key || next.transactionId!==waiting.transactionId) throw Error("Check the original payment.");
                setWaiting(next);
              })}>Check payment</Button>
            </> : <Button type="button" onClick={()=>accept(waiting)}>Done</Button>}
          </> : waiting ? <>
            {waiting.action==="hold" ? <p>Basket held · #{waiting.id} · {waiting.name}</p>
              : waiting.action==="convert" ? <>
                <strong>{waiting.payment?.method==="due"?"Part paid":"Paid"} · {waiting.invoice} · {waiting.total.toFixed(2)} · {waiting.quoteNumber}</strong>
                {waiting.payment && <p>Cash {waiting.payment.cash.toFixed(2)} · {labels[waiting.payment.method]} {waiting.balance?.toFixed(2)}</p>}
              </>
              : waiting.action==="transition" ? <p>Status updated · {waiting.quoteNumber} · {waiting.status}</p>
              : waiting.action==="quote" ? <p>Draft saved · {waiting.quoteNumber} · {waiting.total.toFixed(2)}</p>
              : <>
                <strong>Basket retrieved · #{waiting.id}</strong>
                {waiting.customer && <p>{waiting.customer.name} · #{waiting.customer.id}</p>}
                {waiting.delivery && <p>Delivery · {waiting.delivery.name} · {waiting.delivery.address}. Review the current fee at payment.</p>}
                {waiting.charges?.map((c,i)=><p key={i}>{c.label} · {c.amount.toFixed(2)}</p>)}
                {waiting.items.map(i=><p key={i.variantId+":"+(i.uomConversionId??0)}>{i.productName} · {i.sku} × {i.quantity} {i.unit}
                  {i.batchId && <> · {i.batch} #{i.batchId}</>}{i.serialNumbers && <> · {i.serialNumbers.join(", ")}</>}
                  {i.priceOverride && <> · Override {i.priceOverride.unitPrice.toFixed(2)}</>}</p>)}
              </>}
            <Button type="button" onClick={()=>accept(waiting)}>{waiting.action==="retrieve"?"Open basket":"Done"}</Button>
          </> : receipt ? <>
            <strong>{receipt.invoice} · {receipt.status}</strong>
            <p>{new Date(receipt.date).toLocaleString()}</p>
            {receipt.items.map((i,index)=><div key={index} className="break-words border-b pb-2">
              <p>{i.name} · {i.variant} × {i.quantity} {i.unit} · {i.total.toFixed(2)}</p>
              {i.unitPrice!=null && <p>{i.overridden?"Overridden price":"Unit price"} · {i.unitPrice.toFixed(2)} / {i.unit}</p>}
              {!!i.serials.length && <p>{i.serials.join(", ")}</p>}
            </div>)}
            <p>Discount {receipt.discount.toFixed(2)} · VAT {receipt.vat.toFixed(2)} · Charges {receipt.charges.toFixed(2)}</p>
            {receipt.chargeLines?.map((c,i)=><p key={i}>{c.label} · {c.amount.toFixed(2)}</p>)}
            {receipt.deliveryFee != null && <p>Delivery · {receipt.deliveryFee.toFixed(2)}</p>}
            <strong>Total {receipt.total.toFixed(2)}</strong>
            {receipt.payments.map((p,i)=><p key={i}>{p.method} · {p.amount.toFixed(2)}</p>)}
            {receipt.refunded!=null && receipt.refunded>0 && <p>Refunded {receipt.refunded.toFixed(2)}</p>}
            {actions(receipt)}
            <p>Due {receipt.due.toFixed(2)} · Change {receipt.change.toFixed(2)}</p>
            <Button type="button" variant="outline" onClick={()=>{setNotice("");setReceipt(undefined);}}>Back</Button>
          </> : history ? <>
            {menu?.receiptFilters && <div className="grid grid-cols-2 gap-2">
              {(["from","to"] as const).map(key=><label key={key}>{key==="from"?"From":"Through"} (shop date)
                <Input type="date" value={filters[key]} onChange={e=>setFilters({...filters,[key]:e.target.value})}/>
              </label>)}
              <label className="col-span-2">Refund status
                <select className="ml-2 rounded border p-2" value={filters.refund} onChange={e=>setFilters({...filters,refund:e.target.value as typeof filters.refund})}>
                  {refundFilters.map((f,i)=><option key={f} value={f}>{["All","Completed, no return","Partial return","Fully refunded"][i]}</option>)}
                </select>
              </label>
            </div>}
            <strong>{history.branch?"Branch receipts":"My register receipts"}</strong>
            <div className="flex gap-2">
              <Input aria-label="Invoice number" placeholder="Invoice number" maxLength={80} value={filters.search} onChange={e=>setFilters({...filters,search:e.target.value})}/>
              <Button type="button" onClick={()=>lookup()}>Find receipts</Button>
            </div>
            <Button type="button" variant="outline" onClick={()=>setHistory(undefined)}>Back to list</Button>
            {!history.items.length && <p>No receipts found</p>}
            {history.items.map(r=><Button type="button" variant="outline" className="h-auto flex-wrap" key={r.id} onClick={()=>copy(r.id)}>
              {r.invoice} · {r.total.toFixed(2)} · {r.status}{r.hasReturns && r.status==="completed"?" · Partial return":""}{r.delivery?" · Delivery":""} · {new Date(r.date).toLocaleString()}
            </Button>)}
            {history.more && <Button type="button" onClick={()=>lookup(true)}>Load more</Button>}
          </> : detail ? <>
            <strong>{detail.number} · {detail.status}</strong>
            {actions(detail)}
            {detail.validUntil && <p>Valid until {detail.validUntil.slice(0,10)}</p>}
            {detail.customer && <p>{detail.customer}</p>}
            {detail.items.map((i,index)=><p key={index}>{i.name} · {i.quantity} × {i.price.toFixed(2)} · {i.total.toFixed(2)}
              {detail.selections?.[index]?.overridden && " · Override"}
              {detail.selections?.[index]?.batchId && <> · Batch #{detail.selections[index].batchId}</>}
              {detail.selections?.[index]?.serialNumbers && <> · {detail.selections[index].serialNumbers?.join(", ")}</>}</p>)}
            {detail.charges?.map((c,i)=><p key={i}>{c.label} · {c.amount.toFixed(2)}</p>)}
            {detail.deliveryFee!=null && <p>Delivery · {detail.deliveryFee.toFixed(2)}</p>}
            <p>Discount {detail.discount.toFixed(2)} · VAT {detail.vat.toFixed(2)}</p>
            <strong>Total {detail.total.toFixed(2)}</strong>
            {detail.notes && <p className="break-words">{detail.notes}</p>}
            {detail.validUntil && <p>Valid until {detail.validUntil}</p>}
            {menu && !change && mayConvert(menu,detail,!cart.length) && (gateway ? <div className="grid gap-2 rounded-md border p-3">
              <strong>{gatewayLabel[gateway]}</strong>
              {menu.gateways?.split && <label>Cash portion (optional)<Input inputMode="decimal" value={cash} placeholder="0.00" onChange={e=>setCash(e.target.value)}/></label>}
              {portion?<p>Cash {portion.cash.toFixed(2)} · {gatewayLabel[gateway]} {portion.balance.toFixed(2)}</p>:
                <p>Check the cash portion{gateway==="bangla_qr"?" and QR amount (10 to 500,000)":""}.</p>}
              <Button type="button" disabled={!portion} onClick={()=>portion && write({action:"verified",method:gateway,
                ...quoteCapabilities(detail),id:detail.id,version:detail.version,
                shiftId:menu.shiftId,total:detail.total,cash:portion.cash})}>Start verified payment</Button>
              <Button type="button" variant="outline" onClick={()=>setGateway(undefined)}>Cancel payment</Button>
            </div> : method ? <div className="grid gap-2 rounded-md border p-3">
              <strong>Cash + {labels[method]}</strong>
              <label>Cash portion<Input inputMode="decimal" autoFocus value={cash} onChange={e=>setCash(e.target.value)}/></label>
              {split ? <p>Cash {split.payment.cash.toFixed(2)} · {labels[method]} {split.balance.toFixed(2)}
                {split.payment.points ? " · "+split.payment.points+" points" : ""}</p>
                : <p>Enter a positive cash amount below the total{method==="loyalty_points"?" within the redemption limits":""}.</p>}
              <Button type="button" disabled={!split} onClick={()=>split && write({action:"convert",...quoteCapabilities(detail),
                id:detail.id,version:detail.version,shiftId:menu.shiftId,total:detail.total,payment:split.payment})}>Confirm split payment</Button>
              <Button type="button" variant="outline" onClick={()=>setMethod(undefined)}>Cancel payment</Button>
            </div> : confirming ? <>
              <p>Confirm only after receiving exact cash of {detail.total.toFixed(2)} for {detail.number}.</p>
              <Button type="button" onClick={()=>write({action:"convert",...quoteCapabilities(detail),id:detail.id,version:detail.version,
                shiftId:menu.shiftId,total:detail.total})}>Confirm cash payment</Button>
              <Button type="button" variant="outline" onClick={()=>setConfirming(false)}>Cancel payment</Button>
            </> : <>
              <Button type="button" onClick={()=>setConfirming(true)}>Convert to cash sale</Button>
              {gatewayMethods.map(m=>menu.gateways?.[m] && <Button key={m} type="button" variant="outline"
                onClick={()=>{setCash("");setGateway(m);}}>Pay by {gatewayLabel[m]}</Button>)}
              {detail.linkedCustomer && quoteMethods.map(m=>menu.methods?.[m] && <Button key={m} type="button" variant="outline"
                onClick={()=>{setCash("");setMethod(m);}}>Cash + {labels[m]}</Button>)}
            </>)}
            {detail.saleId && menu?.receipts && <Button type="button" onClick={()=>copy(detail.saleId!)}>View linked receipt</Button>}
            {!gateway && !confirming && !method && menu?.create && (change ? <>
              <p>Mark {detail.number} as {change}? This changes the record only. No message is sent.</p>
              <Button type="button" onClick={()=>write({action:"transition",id:detail.id,version:detail.version,to:change})}>Confirm status</Button>
              <Button type="button" variant="outline" onClick={()=>setChange(undefined)}>Keep current status</Button>
            </> : <div className="flex flex-wrap gap-2">{quoteActions(detail.status).map(to=>
              <Button key={to} type="button" size="sm" variant="outline" onClick={()=>setChange(to)}>
                {to==="cancelled"?"Cancel quotation":"Mark as "+to}
              </Button>)}</div>)}
            <Button type="button" variant="outline" onClick={()=>{setGateway(undefined);setConfirming(false);setMethod(undefined);setChange(undefined);setNotice("");setDetail(undefined);}}>Back to list</Button>
          </> : !menu ? <Button type="button" onClick={()=>load(search)}>Check saved baskets</Button> : <>
            {menu.receipts && <Button type="button" variant="outline" onClick={()=>lookup()}>Receipt history</Button>}
            {cart.length>0 && (!basic ? <p>Use connected base units without clearance or manual VAT.</p> : <>
              {(fees || customerId) && !menu.handoff ? <p>Check access to customer and delivery holds.</p> :
                <div className="flex gap-2">
                  <Input aria-label="Hold name" maxLength={120} placeholder="Hold name" value={name} onChange={e=>setName(e.target.value)}/>
                  <Button type="button" disabled={!name.trim()} onClick={()=>write({action:"hold",...(packed && {packs:true}),items,name,...pricing,...extras,...(customerId && {customerId}),...(menu.handoff && {handoff:true})})}>Hold basket</Button>
                </div>}
              {packed && !menu.packQuotes && <p>Packaged quotations need updated connected pricing.</p>}
              {(!packed || menu.packQuotes) && menu.create && <div className="grid gap-2 rounded-md border p-3">
                <strong>Quotation · {customerId?"Customer #"+customerId:"Walk-in"}</strong>
                <Input aria-label="Quotation notes" maxLength={500} placeholder="Notes (optional)" value={notes}
                  onChange={e=>{setNotes(e.target.value);setReview(undefined);}}/>
                {review ? <>
                  {review.packages?.map((p,i)=><p key={i}>{p.name} · {p.quantity} {p.unit} × {p.factor} · {p.price.toFixed(2)} / {p.unit}</p>)}
                  {review.charges?.map((c,i)=><p key={i}>{c.label} · {c.amount.toFixed(2)}</p>)}
                  {review.deliveryFee!=null && <p>Delivery · {review.deliveryFee.toFixed(2)}</p>}
                  <p>Discount {(review.savings ?? 0).toFixed(2)} · VAT {review.vat.toFixed(2)} · Total {review.total.toFixed(2)}</p>
                  <Button type="button" onClick={()=>write({action:"quote",...offer,review:review.review})}>Save draft quotation</Button>
                </> : <Button type="button" onClick={()=>run(async()=>setReview(await request<BasketReview>({action:"review",...offer})))}>Review quotation</Button>}
              </div>}
            </>)}
            <div className="flex gap-2">
              <Input aria-label="Find saved baskets" placeholder="Hold name or quotation number" maxLength={80} value={search} onChange={e=>setSearch(e.target.value)}/>
              <Button type="button" variant="outline" onClick={()=>load(search)}>Search / refresh</Button>
            </div>
            {!cart.length && <>
              <strong>Retrieve a hold</strong>
              {menu.receiptFilters && <p className="text-sm">Shared holds open on web and installed tills. Use an updated installed till for advanced selections.</p>}
              {!menu.holds.length && <p>No holds found</p>}
              {menu.holds.map(h=><Button type="button" className="h-auto whitespace-normal break-all" variant="outline" key={h.id}
                disabled={h.compatibility==="web"} onClick={()=>write({action:"retrieve",id:h.id,...capable})}>{h.name}{h.compatibility && (" · "+({web:"Web only",shared:"Shared",installed:"Installed only"})[h.compatibility])} · #{h.id} · {h.count} {h.count===1?"line":"lines"}{h.delivery?" · Delivery":""}</Button>)}
            </>}
            {menu.view && <>
              <strong>Branch quotations</strong>
              {!menu.quotes.length && <p>No quotations found</p>}
              {menu.quotes.map(q=><Button type="button" variant="outline" key={q.id}
                onClick={()=>run(async()=>setDetail(await request<BranchQuoteDetail>({action:"detail",id:q.id})))}>
                {q.number} · {q.status} · {q.total.toFixed(2)}
              </Button>)}
            </>}
          </>}
        </fieldset>
      </DialogContent>
    </Dialog>
  </>;
}

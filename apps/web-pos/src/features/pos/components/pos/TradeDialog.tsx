import { useEffect, useRef, useState } from "react";
import { isAxiosError } from "axios";
import QRCode from "qrcode";
import api from "@/api/axios";
import { useCustomerStore } from "@/store/useCustomerStore";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  assignmentReady,
  blankTrade,
  pricingCommand, isPricingPreview, type PricingPreview,
  editTender, reviewedTender, startTender, tenderState, needsPricingReview, hasTenderChoice,
  reversalLines,
  selectReversalLine,
  basketTradeActions,
  trackedReplacements,
  previewCommand,
  isExchangePreview,
  tradeCommand,
  redemptionPoints,
  usedBasket,
  type Basket,
  type ExchangePreview,
  type TradeForm,
  type TradeHistory,
  type TradeRights,
  type TradeReceipt,
  type Original,
} from "@ezpos/pos-core";
import {
  ExchangeSettlement,
  RefundDestination,
  StockRouting,
  exchangeRefunds,
  reviewMessage,
} from "./ReversalOptions";

import { SalesCredit } from "./SalesCredit";
import { TenderOptions } from "./TenderOptions";

const call = async <T,>(body: unknown) =>
  (await api.post<{ data: T }>("/auth/device/trade", body)).data.data;
const title = {
  tenders: "Gift card, split and reviewed cash",
  due: "Customer due",
  store_credit: "Pay with store credit",
  loyalty_points: "Redeem loyalty points",
  card: "Verified card",
  bangla_qr: "Bangla QR",
  return: "Return items",
  exchange: "Exchange",
  void: "Void sale",
  cancelled: "Not posted",
};
const input = "block w-full rounded-md border px-3 py-2 mt-1";
const money = (v: number) => v.toFixed(2);
type Props = {
  lineNames?:string[];
  requested?:number;
  reviewRequired?:boolean;
  blocked: boolean;
  basket: () => Omit<Basket, "shiftId">;
  finish: () => void;
};
export function TradeDialog({ lineNames, requested, blocked, basket, finish, reviewRequired = false }: Props) {
  const [open, show] = useState(false),
    [busy, busySet] = useState(false),
    lock = useRef(false);
  const [form, set] = useState<TradeForm>(),
    [order, setOrder] = useState<Basket>(),
    [rights, allow] = useState<TradeRights>();
  const [invoice, search] = useState(""),
    [original, select] = useState<Original>(),
    [preview, setPreview] = useState<ExchangePreview>(),
    [pricing, setPricing] = useState<PricingPreview>(),
    [history, save] = useState<TradeHistory>({});
  const [error, fail] = useState(""),
    [result, present] = useState<TradeReceipt>(),
    [code, image] = useState("");
  const pending = history.pending;
  const customer = useCustomerStore(s=>s.showCustomerInfo);
  useEffect(() => {
    void call<TradeHistory>({ action: "local" })
      .then((h) => {
        if (h.pending) {
          save(h);
          show(true);
        }
      })
      .catch(() => fail("Check local register storage."));
  }, []);
  async function run(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    busySet(true);
    fail("");
    try {
      await task();
    } catch (e) {
      try {
        save(await call<TradeHistory>({ action: "local" }));
      } catch {
        fail("Check the original register.");
        return;
      }
      fail(
        isAxiosError(e)
          ? e.response?.data?.message ||
              "Check the connection before continuing."
          : e instanceof Error
            ? e.message
            : "Check register storage.",
      );
    } finally {
      lock.current = false;
      busySet(false);
    }
  }
  function start() {
    show(true);
    setPricing(undefined);
    set(undefined);
    setOrder(undefined);
    present(undefined);
    image("");
    allow(undefined);
    select(undefined);
    setPreview(undefined);
    search("");
    void run(async () => {
      const h = await call<TradeHistory>({ action: "local" });
      save(h);
      if (h.pending) return;
      if (blocked)
        throw Error("Finish the previous checkout or refresh the quote.");
      const {
        data: { data: shift },
      } = await api.get<{ data: { id: number; terminalId: number } | null }>(
        "/sessions/current",
      );
      if (!shift || shift.terminalId !== window.ezposDesktop?.terminalId)
        throw Error("Open a shift on this register first.");
      setOrder({ ...structuredClone(basket()), shiftId: shift.id });
      allow(await call<TradeRights>({ action: "status" }));
    });
  }
  const handled=useRef(requested);
  useEffect(()=>{
    if(handled.current===requested)return;
    handled.current=requested;
    if(!open && !busy && !blocked)start();
  },[requested,blocked,busy,open,start]);
  function checkReplacement() {
    if (!order || !form || form.action === "return" || form.action === "void") return;
    // A background refresh or shortcut can change the basket while the
    // dialog is open. A matching total alone does not identify its contents.
    try {
      if (!blocked && JSON.stringify({...basket(),shiftId:order.shiftId}) === JSON.stringify(order)) return;
    } catch {
      // The current basket may no longer qualify for an exchange.
    }
    resetOriginal();
    setPricing(undefined);
    if (form.action !== "exchange") {
      set(undefined);
      setOrder(undefined);
      throw Error("The basket changed. Reopen Payments & returns and review the items again.");
    }
    throw Error("The replacement basket changed. Reopen Payments & returns and review the items again.");
  }
  async function submit(recover: boolean) {
    image("");
    let body: unknown;
    if (recover && pending) body = {
      action: "recover", key: pending.key,
      ...(pending.action === "tenders" && {tenders: true}),
      ...(pending.commission && {commission:true}),
    };
    else if (form && order) {
      if (review) throw Error(review);
      checkReplacement();
      if (previewRequired && (!preview || form.amount !== String(preview.difference)))
        throw Error("Preview this exchange again before confirming.");
      if (tender && !tender.ready) throw Error("Check the allocation and review the total.");
      if (tender) {
        set({...form, giftCode:"", pricingPin:""});
      }
      body = {
        ...tradeCommand(form, order, original, rights?.redemption),
        key: crypto.randomUUID(),
      };
      if (!tender) set({ ...form, pin: "", reference:"", externalConfirmed: false });
      setPreview(undefined);
    } else return;
    const receipt = await call<TradeReceipt>(body);
    if (usedBasket(receipt)) finish();
    present(receipt);
    set(undefined);
    save(await call<TradeHistory>({ action: "local" }));
    if (receipt.status === "pending" && receipt.code)
      image(await QRCode.toDataURL(receipt.code, { width: 300, margin: 4 }));
  }
  const tender = order && rights && form && (form.action === "tenders" || form.action === "due")
    ? tenderState(form, order, rights, pricing) : undefined;
  async function checkPrices() {
    if (!order || !form || !tender?.canReview) return;
    checkReplacement();
    const draft = editTender(form, {vatPercent: form.vatPercent ?? ""});
    setPricing(undefined);
    set(draft);
    const quote = await call<unknown>(pricingCommand(draft, order));
    if (!isPricingPreview(quote)) throw Error("Review current prices again.");
    setPricing(quote);
    set(reviewedTender(draft, quote));
  }
  const options = !!rights?.reversalOptions;
  const previewRequired = options && form?.action === "exchange";
  const review = options && original && form ? reviewMessage(original, form.action) : "";
  function patch(change: Partial<TradeForm>) {
    if (!form) return;
    if (tender) {
      const next = editTender(form, change);
      if (!next.pricingReview) setPricing(undefined);
      set(next);
      return;
    }
    // A change in items or stock routing requires a new calculation.
    // Changes to settlement or notes only require fresh approval.
    const edit = previewRequired && Object.keys(change).some(k =>
      !["pin","reason","refundMethod","collectionMethod","reference","externalConfirmed"].includes(k));
    if (edit) setPreview(undefined);
    set({...form, pin:"", ...change, ...(edit && {amount:"", reference:"", externalConfirmed:false})});
  }
  function resetOriginal() {
    setPreview(undefined);
    select(undefined);
    if (form) set({...blankTrade, action:form.action});
  }
  async function lookup() {
    if (!form) return;
    resetOriginal();
    const sale = await call<Original>({ action: "lookup", invoice });
    select(sale);
    if (options && form.action !== "void") {
      const methods = sale.refundMethods;
      const refundMethod = methods?.includes("original_tenders") ? "original_tenders" : methods?.[0];
      set({...blankTrade, action:form.action, category:"customer_request", disposition:"restock",
        ...(form.action === "return" && refundMethod && {refundMethod})});
    }
  }
  async function calculate() {
    if (!order || !original || !form) return;
    checkReplacement();
    setPreview(undefined);
    const result = await call<unknown>(previewCommand(form, order, original));
    if (!isExchangePreview(result, order.total))
      throw Error("Check the original invoice and refresh replacement prices.");
    const refundMethod = exchangeRefunds(original)[0];
    const collectionMethod = original.collectionMethods?.[0];
    if ((result.difference < 0 && !refundMethod) || (result.difference > 0 && !collectionMethod))
      throw Error("Ask a manager to review the payment options in the web POS.");
    const {refundMethod: _oldRefund, collectionMethod: _oldCollection, ...selection} = form;
    set({...selection, pin:"", amount:String(result.difference), reference:"", externalConfirmed:false,
      ...(result.difference < 0 && refundMethod && {refundMethod}),
      ...(result.difference > 0 && collectionMethod && {collectionMethod})});
    setPreview(result);
  }
  const filled = !!order?.items.length;
  const tracked = order ? trackedReplacements(order) : [];
  const choices = filled
    ? basketTradeActions(order!, rights)
      .filter(a => a !== "tenders" || hasTenderChoice(order!, rights))
      .filter(a => !(reviewRequired || needsPricingReview(order!)) ||
        (rights?.pricingReview && (a === "due" || a === "tenders")))
    : (["return", "void"] as const);
  const {available,selected,restock,rows,next,editQuantity,toggle,serialChoices} = reversalLines(original,form);
  const reverse = form && ["return", "exchange", "void"].includes(form.action);
  const approval = reverse && !!original && !review && (!previewRequired || !!preview);
  const r = result ?? (!pending && !form ? history.last : undefined);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={start}
        disabled={busy || (blocked && !pending)}
      >
        Payments & returns
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!lock.current && !pending) {
            show(v);
            set(undefined);
          }
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {form?.action === "tenders" ? "Allocate payment" : form ? title[form.action] : "Payments & returns"}
            </DialogTitle>
            <DialogDescription>
              Counter {window.ezposDesktop?.terminalId}{" "}
              {order ? "· Shift #" + order.shiftId : ""}{" "}
              {filled ? "· Basket " + money(tender?.total ?? order!.total) : ""}
              {!pending && !result && tracked.map(i=><span key={i.variantId} className="block">
                {i.serialNumbers?.join(", ") ?? "Batch #"+i.batchId} × {i.quantity}
                {i.trackedPackSize && " × "+i.trackedPackSize+" pieces"}
                {i.priceOverride && <> · Unit price {money(i.priceOverride.unitPrice)} · {i.priceOverride.reason}</>}
              </span>)}
              {!pending && !result && order?.delivery && <>
                <span className="block">Delivery · {money(order.delivery.quotedFee)} · {order.delivery.name}</span>
                <span className="block break-words">{order.delivery.phone} · {order.delivery.address}</span>
              </>}
              {!pending && !result && order?.charges?.map((c,i)=><span className="block" key={i}>{c.label} · {money(c.amount)}</span>)}
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {r && (
            <section className="space-y-2 rounded-lg border bg-muted/40 p-4 text-sm">
              <p className="font-semibold">
                {r.action === "tenders" ? "Payment" : title[r.action]} · {r.status}
              </p>
              {r.invoice && (
                <p className="font-mono">
                  {r.invoice}
                  {r.replacement ? " → " + r.replacement : ""}
                </p>
              )}
              {r.total != null && (
                <p>
                  Total {money(r.total)} · Cash {money(r.cash!)} ·{" "}
                  {r.redeemed != null
                    ? "Redeemed " + money(r.redeemed) + (r.points != null ? " · " + r.points + " points" : "")
                    : r.due != null
                    ? "Due " + money(r.due)
                    : "Provider " + money(r.providerAmount!)}
                </p>
              )}
              {r.tenders?.filter(row => row.method !== "due").map(row => <p key={row.method}>
                {row.method === "gift_card" ? "Gift card" : row.method === "store_credit" ? "Store credit" : "Loyalty"} · {money(row.amount)}
              </p>)}
              {r.cashOut != null && r.action !== "exchange" && (
                <p>
                  Cash out {money(r.cashOut)} · Due reduced{" "}
                  {money(r.receivableReduction ?? 0)} · Electronic{" "}
                  {money(r.electronic ?? 0)}
                </p>
              )}
              {!!r.storeCredit && <p>Store credit issued {money(r.storeCredit)}</p>}
              {r.disposition && <p>Stock disposition · {r.disposition}</p>}
              {r.difference != null && (
                r.externalIn ? <p>{r.collectionMethod === "card" ? "External card" : "External Bangla QR"} · {money(r.externalIn)}</p>
                  : r.electronic ? <p>Electronic refund {money(r.electronic)}</p>
                  : <p>Cash difference {money(r.difference)}</p>
              )}
              {r.status === "review" && <p>Ask a manager to check payment status in the web POS before handling money again.</p>}
              {code && pending && (
                <>
                  <img
                    src={code}
                    className="mx-auto max-w-full"
                    alt="Payment QR"
                  />
                  <p>
                    {r.action === "card"
                      ? "Customer scans to open hosted card checkout."
                      : "Scan with a Bangla QR app."}
                  </p>
                </>
              )}
              <p className="break-all font-mono text-xs">
                {r.transactionId} {r.key}
              </p>
            </section>
          )}
          {pending ? (
            <>
              <p className="break-all text-sm">
                Check {pending.key} before taking or returning money again.
              </p>
              <Button
                disabled={busy}
                onClick={() => void run(() => submit(true))}
              >
                Check original transaction
              </Button>
            </>
          ) : result ? (
            <Button onClick={() => show(false)}>Done</Button>
          ) : rights && order && !form ? (
            <>
              {reviewRequired && <p>Choose a payment method, then review prices and VAT for manager approval.</p>}
              {choices
                .filter((a) => rights[a])
                .map((a) => (
                  <Button
                    key={a}
                    onClick={() => {
                      setPreview(undefined);
                      select(undefined);
                      search("");
                      fail("");
                      setPricing(undefined);
                      set(startTender({ ...blankTrade, action: a }, order, reviewRequired));
                    }}
                  >
                    {a === "tenders" && !rights.gift_card ? "More payment options" : title[a]}
                  </Button>
                ))}
              {!choices.some((a) => rights[a]) && (
                <p>No available actions for this basket and operator.</p>
              )}
              {!filled && rights.exchange && (
                <p className="text-sm">
                  To exchange an item, add its replacement to the basket first.
                </p>
              )}
            </>
          ) : form && order ? (
            <fieldset disabled={busy} className="grid gap-3 text-sm">
              {reverse ? (
                <>
                  <label>
                    Original invoice
                    <input
                      className={input}
                      value={invoice}
                      maxLength={50}
                      onChange={(e) => {
                        search(e.target.value);
                        resetOriginal();
                      }}
                    />
                  </label>
                  <Button
                    variant="outline"
                    onClick={() => void run(lookup)}
                  >
                    Find sale
                  </Button>
                  {original && (
                    <p>
                      {original.invoice} · Total {money(original.total)} · Due{" "}
                      {money(original.due)}
                    </p>
                  )}
                  {review && <p role="alert" className="rounded border p-3">{review}</p>}
                  {original && !review && (
                    <>
                      {options && form.action !== "void" && <StockRouting form={form} patch={patch}/>}
                      {rows.map(row => (
                        <div key={row.id} className="flex items-center justify-between gap-2">
                          <span>{row.name} #{row.id} × {row.quantity} {row.unit || "base units"}</span>
                          <Button variant="outline" onClick={() => patch(row.remove)}>Remove line #{row.id}</Button>
                        </div>
                      ))}
                      {form.action !== "void" && (
                        <label>
                          Original line
                          <select
                            className={input}
                            value={form.line}
                            onChange={(e) =>
                              patch(selectReversalLine(form.action,available.find(l=>l.saleItemId===Number(e.target.value))))
                            }
                          >
                            <option value={0}>Select a returnable item</option>
                            {available
                              .map((l) => (
                                <option key={l.saleItemId} value={l.saleItemId}>
                                  {l.name} · {l.sku} · {l.remaining} {l.baseUnit} left{l.packFactor ? ` · ${l.packUnit || "pack"} × ${l.packFactor}` : ""}
                                </option>
                              ))}
                          </select>
                        </label>
                      )}
                      {toggle && <Button variant="outline" onClick={() => patch(toggle)}>
                        {form.partial ? "Exchange whole line" : "Exchange part of this line"}
                      </Button>}
                      {editQuantity && (
                        <div className="grid gap-2">
                          {selected?.packFactor && <label>
                            Return unit
                            <select className={input} value={form.byPack?"pack":"base"}
                              onChange={e=>patch({byPack:e.target.value==="pack",quantity:"",serialIds:[],amount:"",pin:""})}>
                              <option value="base">Base units {selected.baseUnit}</option>
                              <option value="pack" disabled={selected.remaining<selected.packFactor}>
                                {selected.packUnit || "Pack"} × {selected.packFactor}
                              </option>
                            </select>
                          </label>}
                          <label>
                            {form.byPack?"Whole packages":selected?.weighted?"Weight":"Base units"}
                            {form.disposition && form.disposition !== "restock" ? " to return" : " to restock"}
                            <input className={input} value={form.quantity} disabled={!selected}
                              inputMode={selected?.weighted?"decimal":"numeric"}
                              onChange={e=>patch({quantity:e.target.value,serialIds:[],amount:"",pin:""})}/>
                          </label>
                          {selected?.weighted && <p>Use up to three decimals in {selected.baseUnit || "the original unit"}.</p>}
                          {restock && <p>{form.disposition && form.disposition !== "restock" ? "Return" : "Restock"} {restock.quantity} {selected?.baseUnit || "base units"}</p>}
                          {serialChoices && restock && <fieldset className="grid gap-2">
                            <legend>Returned serials · {form.serialIds?.length??0} of {restock.quantity}</legend>
                            <div className="grid max-h-40 gap-2 overflow-y-auto">
                              {serialChoices.map(s=><label key={s.id} className="flex items-center gap-2 break-all">
                                <input type="checkbox" checked={s.checked} onChange={()=>patch(s.change)} />
                                {s.code}
                              </label>)}
                            </div>
                          </fieldset>}
                        </div>
                      )}
                      {next && <Button variant="outline" onClick={() => patch(next)}>Add another line</Button>}
                      {form.action === "exchange" && !options && (
                        <label>
                          Cash difference (+ collect, − pay)
                          <input
                            className={input}
                            value={form.amount}
                            onChange={(e) => patch({ amount: e.target.value })}
                          />
                        </label>
                      )}
                      {options && form.action === "return" && <RefundDestination
                        form={form} patch={patch} methods={original.refundMethods ?? []}/>}
                      {previewRequired && (preview
                        ? <ExchangeSettlement original={original} preview={preview} form={form} patch={patch}/>
                        : <Button onClick={() => void run(calculate)}>Preview exchange</Button>)}
                      {form.action === "void" ? (
                        <p>Confirm only to reverse this entire sale, including stock and eligible cash payments.</p>
                      ) : !options && (
                        <p>Restock resalable goods only. Check the original payment and goods before confirming.</p>
                      )}
                      {approval && <>
                        <label>
                          Reason
                          <input
                            className={input}
                            maxLength={180}
                            value={form.reason}
                            onChange={(e) => patch({ reason: e.target.value })}
                          />
                        </label>
                        <label>
                          Your manager PIN
                          <input
                            className={input}
                            type="password"
                            autoComplete="off"
                            maxLength={8}
                            value={form.pin}
                            onChange={(e) => patch({ pin: e.target.value })}
                          />
                        </label>
                      </>}
                    </>
                  )}
                </>
              ) : (
                <>
                  {rights?.commission && <SalesCredit team={rights.commission} choice={form.staff}
                    disabled={busy} onChange={staff=>patch({staff})}
                    labels={order.items.map((i,index)=>(index+1)+". "+(lineNames?.[index] ?? "#"+i.variantId)+" × "+i.quantity)}/>}
                  {form.action === "tenders" && order.customerId && (
                    <p>Customer · {customer?.id === order.customerId ? customer?.name : ""} #{order.customerId}</p>
                  )}
                  {tender && rights && <TenderOptions form={form} basket={order} rights={rights}
                    preview={pricing} patch={patch} check={() => void run(checkPrices)}/>}
                  {form.action !== "tenders" && <>
                  {(form.action === "store_credit" || form.action === "loyalty_points") && (
                    <p>Deduct the remaining amount from {customer?.id===order.customerId ? customer?.name : "customer"} #{order.customerId}.</p>
                  )}
                  {rights?.split && (
                    <label>
                      Cash portion (optional)
                      <input
                        className={input}
                        inputMode="decimal"
                        value={form.amount}
                        onChange={(e) => patch({ amount: e.target.value })}
                      />
                    </label>
                  )}
                  <p className="text-lg font-semibold">
                    {title[form.action]} ·{" "}
                    {tender ? (tender.balance == null ? "Check amounts" : money(tender.balance)) :
                      money(order.total - Number(form.amount || 0))}
                    {form.action === "loyalty_points" && rights?.redemption && (
                      <span className="block text-sm">
                        {redemptionPoints(order.total, Number(form.amount || 0), rights.redemption)} points
                        {" · "}Each worth {rights.redemption.rate}
                        {" · "}Minimum {rights.redemption.min}
                        {rights.redemption.max != null && " · Maximum " + rights.redemption.max}
                      </span>
                    )}
                  </p>
                  </>}
                </>
              )}
              {(!reverse || approval) && (
                <Button onClick={() => void run(() => submit(false))}
                  disabled={(!reverse && !assignmentReady(form.staff,order.items.length,rights?.commission)) ||
                    (!!tender && !tender.ready) || !!preview && preview.difference > 0 && form.collectionMethod !== "cash" &&
                    (!form.externalConfirmed || (form.reference?.trim().length ?? 0) < 3)}>
                  Confirm {form.action === "tenders" ? "payment" : title[form.action].toLowerCase()}
                </Button>
              )}
              <Button
                variant="outline"
                onClick={() => {
                  set(undefined);
                  fail("");
                }}
              >
                Back
              </Button>
            </fieldset>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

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
  blankTrade,
  reversalLines,
  selectReversalLine,
  basketTradeActions,
  trackedReplacements,
  tradeCommand,
  redemptionPoints,
  usedBasket,
  type Basket,
  type TradeForm,
  type TradeHistory,
  type TradeRights,
  type TradeReceipt,
  type Original,
} from "@ezpos/pos-core";

const call = async <T,>(body: unknown) =>
  (await api.post<{ data: T }>("/auth/device/trade", body)).data.data;
const title = {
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
  requested?:number;
  blocked: boolean;
  basket: () => Omit<Basket, "shiftId">;
  finish: () => void;
};
export function TradeDialog({ requested, blocked, basket, finish }: Props) {
  const [open, show] = useState(false),
    [busy, busySet] = useState(false),
    lock = useRef(false);
  const [form, set] = useState<TradeForm>(),
    [order, setOrder] = useState<Basket>(),
    [rights, allow] = useState<TradeRights>();
  const [invoice, search] = useState(""),
    [original, select] = useState<Original>(),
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
    set(undefined);
    setOrder(undefined);
    present(undefined);
    image("");
    allow(undefined);
    select(undefined);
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
      setOrder({ ...basket(), shiftId: shift.id });
      allow(await call<TradeRights>({ action: "status" }));
    });
  }
  const handled=useRef(requested);
  useEffect(()=>{
    if(handled.current===requested)return;
    handled.current=requested;
    if(!open && !busy && !blocked)start();
  },[requested,blocked,busy,open,start]);
  async function submit(recover: boolean) {
    image("");
    let body: unknown;
    if (recover && pending) body = { action: "recover", key: pending.key };
    else if (form && order) {
      body = {
        ...tradeCommand(form, order, original, rights?.redemption),
        key: crypto.randomUUID(),
      };
      set({ ...form, pin: "" });
    } else return;
    const receipt = await call<TradeReceipt>(body);
    if (usedBasket(receipt)) finish();
    present(receipt);
    set(undefined);
    save(await call<TradeHistory>({ action: "local" }));
    if (receipt.status === "pending" && receipt.code)
      image(await QRCode.toDataURL(receipt.code, { width: 300, margin: 4 }));
  }
  const patch = (change: Partial<TradeForm>) =>
    form && set({ ...form, ...change });
  const filled = !!order?.items.length;
  const tracked = order ? trackedReplacements(order) : [];
  const choices = filled
    ? basketTradeActions(order!, rights)
    : (["return", "void"] as const);
  const {available,selected,restock,rows,next,editQuantity,toggle,serialChoices} = reversalLines(original,form);
  const reverse = form && ["return", "exchange", "void"].includes(form.action);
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
              {form ? title[form.action] : "Payments & returns"}
            </DialogTitle>
            <DialogDescription>
              Counter {window.ezposDesktop?.terminalId}{" "}
              {order ? "· Shift #" + order.shiftId : ""}{" "}
              {filled ? "· Basket " + money(order!.total) : ""}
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
                {title[r.action]} · {r.status}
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
              {r.cashOut != null && (
                <p>
                  Cash out {money(r.cashOut)} · Due reduced{" "}
                  {money(r.receivableReduction ?? 0)} · Electronic{" "}
                  {money(r.electronic ?? 0)}
                </p>
              )}
              {r.difference != null && (
                <p>Cash difference {money(r.difference)}</p>
              )}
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
              {choices
                .filter((a) => rights[a])
                .map((a) => (
                  <Button
                    key={a}
                    onClick={() => {
                      select(undefined);
                      search("");
                      fail("");
                      set({ ...blankTrade, action: a });
                    }}
                  >
                    {title[a]}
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
                      onChange={(e) => {
                        search(e.target.value);
                        select(undefined);
                        patch({...selectReversalLine(form.action),savedLines:[]});
                      }}
                    />
                  </label>
                  <Button
                    variant="outline"
                    onClick={() =>
                      void run(async () =>
                        select(
                          await call<Original>({ action: "lookup", invoice }),
                        ),
                      )
                    }
                  >
                    Find sale
                  </Button>
                  {original && (
                    <>
                      <p>
                        {original.invoice} · Total {money(original.total)} · Due{" "}
                        {money(original.due)}
                      </p>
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
                            {form.byPack?"Whole packages to restock":selected?.weighted?"Weight to restock":"Base units to restock"}
                            <input className={input} value={form.quantity} disabled={!selected}
                              inputMode={selected?.weighted?"decimal":"numeric"}
                              onChange={e=>patch({quantity:e.target.value,serialIds:[],amount:"",pin:""})}/>
                          </label>
                          {selected?.weighted && <p>Use up to three decimals in {selected.baseUnit || "the original unit"}.</p>}
                          {restock && <p>Restock {restock.quantity} {selected?.baseUnit || "base units"}</p>}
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
                      {form.action === "exchange" && (
                        <label>
                          Cash difference (+ collect, − pay)
                          <input
                            className={input}
                            value={form.amount}
                            onChange={(e) => patch({ amount: e.target.value })}
                          />
                        </label>
                      )}
                      <p>
                        Restock resalable goods only. Check the original payment
                        and goods before confirming.
                      </p>
                      <label>
                        Reason
                        <input
                          className={input}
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
                    </>
                  )}
                </>
              ) : (
                <>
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
                    {money(order.total - Number(form.amount || 0))}
                    {form.action === "loyalty_points" && rights?.redemption && (
                      <span className="block text-sm">
                        {redemptionPoints(order.total, Number(form.amount || 0), rights.redemption)} points
                        {" · "}Each worth {rights.redemption.rate}
                        {" · "}Minimum {rights.redemption.min}
                        {rights.redemption.max != null && " · Maximum " + rights.redemption.max}
                      </span>
                    )}
                  </p>
                </>
              )}
              {(!reverse || original) && (
                <Button onClick={() => void run(() => submit(false))}>
                  Confirm {title[form.action].toLowerCase()}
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

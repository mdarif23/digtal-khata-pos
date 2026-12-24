import { useRef, useState } from "react";
import { isAxiosError } from "axios";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { countCash, planCollection } from "@ezpos/pos-core";
import type {
  InvoiceDue,
  RegisterHistory,
  RegisterReceipt,
  RegisterStatus,
  RegisterWrite,
} from "@ezpos/pos-core";
const request = async <T,>(body: unknown) =>
  (await api.post<{ data: T }>("/auth/device/operations", body)).data.data;
const format = (n: number) => n.toFixed(2);
const title = {
  open: "Open shift",
  close: "Close shift",
  cash_in: "Cash in",
  cash_out: "Cash out",
  customer: "New customer",
  collect: "Collect due",
  cancelled: "Not recorded",
};
type Action = RegisterWrite["action"];

export function RegisterActions({
  blocked,
  onCustomerSaved,
}: {
  blocked: boolean;
  onCustomerSaved: () => void;
}) {
  const [open, show] = useState(false);
  const [busy, setBusy] = useState(false),
    locked = useRef(false);
  const [status, setStatus] = useState<RegisterStatus>();
  const [history, setHistory] = useState<RegisterHistory>({});
  const [action, choose] = useState<Action>();
  const [error, setError] = useState("");
  const [amount, setAmount] = useState(""),
    [text, setText] = useState(""),
    [phone, setPhone] = useState("");
  const [drawer, setDrawer] = useState<number>();
  const [counts, setCounts] = useState<Record<number,string>>();
  const [notes, setNotes] = useState("");
  const [invoices, setInvoices] = useState<InvoiceDue[]>([]),
    [selected, select] = useState<InvoiceDue[]>([]);
  const [adding, setAdding] = useState(false);
  const invoice = selected[0];
  const more = status?.rights.collectBatch
    ? invoices.filter(
        (row) =>
          row.customerId === invoice?.customerId &&
          !selected.some((line) => line.saleId === row.saleId),
      )
    : [];
  function pick(lines: InvoiceDue[]) {
    select(lines);
    setAdding(false);
    setAmount("");
  }
  const [result, setResult] = useState<RegisterReceipt>();
  function showResult(receipt: RegisterReceipt) {
    setResult(receipt);
    if (receipt.action === "customer") onCustomerSaved();
  }
  const shift = status?.shift,
    rights = status?.rights;
  const values=status?.denominationCounts ? status.denominationValues : undefined;
  const sheet=counts && values
    ? values.filter(value=>counts[value]).map(value=>({value,count:Number(counts[value])}))
    : undefined;
  const counted=sheet && counts && Object.values(counts).every(n=>/^\d{0,8}$/.test(n))
    ? countCash(sheet) : undefined;
  const number = counts ? counted ?? NaN : Number(amount),
    valid = counts ? counted!==undefined : /^\d{1,8}(\.\d{0,2})?$/.test(amount) && number >= 0;
  const blind=!!shift && (shift.blindCount || shift.expectedCash==null);
  const difference=action==="close" && !blind && shift?.expectedCash!=null && valid
    ? (Math.round(number*100)-Math.round(shift.expectedCash*100))/100 : undefined;
  const blockers=status?.blockers;
  const stopClose=!!(blockers?.offline || blockers?.payments);
  function reset(a?: Action) {
    setError("");
    choose(a);
    setCounts(undefined);
    setNotes("");
    setAmount("");
    setText("");
    setPhone("");
    pick([]);
    setInvoices([]);
    setResult(undefined);
  }
  async function refresh() {
    const h = await request<RegisterHistory>({ action: "local" });
    setHistory(h);
    if (h.pending) {
      setStatus(undefined);
      return;
    }
    const next = await request<RegisterStatus>({ action: "status" });
    if (action === "close" && (shift?.id !== next.shift?.id ||
        shift?.closeWindow !== next.shift?.closeWindow || !next.rights.close)) {
      // Reopening can keep the same shift ID. Never carry a count across windows.
      reset();
      setError("The shift changed. Check the current drawer before counting again.");
    }
    setStatus(next);
    setDrawer(next.drawers[0]?.id);
  }
  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (e) {
      setStatus(undefined);
      choose(undefined);
      try {
        setHistory(await request<RegisterHistory>({ action: "local" }));
      } catch {}
      setError(
        isAxiosError(e)
          ? e.response?.data?.message ||
              "Check the original register and connection."
          : "Check this register before trying again.",
      );
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  const collection =
    action === "collect" && shift && valid
      ? planCollection(shift.id, selected, number)
      : undefined;
  const allocations =
    collection && "allocations" in collection
      ? collection.allocations
      : undefined;
  function send() {
    let cmd: RegisterWrite;
    if (!ready) return;
    if (action === "open" && drawer) cmd = { action, drawer, amount: number, ...(sheet && {denominations:sheet}) };
    else if (action && shift) {
      const shiftId = shift.id;
      if (action === "cash_in" || action === "cash_out")
        cmd = { action, shiftId, amount: number, note: text.trim() };
      else if (action === "customer")
        cmd = { action, shiftId, name: text.trim(), phone: phone.trim() };
      else if (action === "collect" && collection && !adding) cmd = collection;
      else if (action === "close") cmd = {
        action, shiftId, amount: number, ...(sheet && {denominations:sheet}),
        ...(shift.closeWindow && {closeWindow:shift.closeWindow}),
        ...(status?.denominationCounts && notes.trim() && {notes:notes.trim()}),
      };
      else return;
    } else return;
    void run(async () => {
      const r = await request<RegisterReceipt>({
        ...cmd,
        key: crypto.randomUUID(),
      });
      reset();
      setStatus(undefined);
      showResult(r);
    });
  }
  const ready =
    action === "customer"
      ? !!text.trim() && /^\+?\d{7,18}$/.test(phone.trim())
      : valid &&
        (action === "open"
          ? !!drawer
          : action === "close"
            ? !stopClose
            : number > 0 &&
              (action === "collect" ? !!collection && !adding : !!text.trim()));
  const inputClass = "mt-1 block rounded-md border px-3 py-2 w-full";
  const pending = history.pending;
  const receipt = (r: RegisterReceipt) => (
    <div className="rounded-lg border bg-muted/50 p-3 text-sm space-y-1">
      <p className="font-semibold">
        {title[r.action]}{" "}
        {r.action === "cancelled" ? "· original request blocked" : "· recorded"}{" "}
        {r.amount != null ? format(r.amount) : ""}
      </p>
      {r.customerId && <p>Customer #{r.customerId}</p>}
      {r.invoice && (
        <p>
          {r.invoice} · Remaining {format(r.remaining!)}
        </p>
      )}
      {r.allocations?.map((line) => (
        <p key={line.saleId}>
          {line.invoice} · Paid {format(line.amount)} · Remaining{" "}
          {format(line.remaining)}
        </p>
      ))}
      {r.difference != null && (
        <p>
          Expected {format(r.expected!)} · Difference {format(r.difference)}
        </p>
      )}
      <p className="text-xs break-all text-muted-foreground">{r.key}</p>
    </div>
  );
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          reset();
          show(true);
          setStatus(undefined);
          void run(refresh);
        }}
      >
        Register
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!locked.current) show(v);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {action ? title[action] : "Cash and customers"}
            </DialogTitle>
            <DialogDescription>
              Counter {window.ezposDesktop?.terminalId} ·{" "}
              {shift
                ? shift.registerName + " · Shift #" + shift.id
                : "Connected register"}
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {busy && <p role="status">Checking register…</p>}
          {pending ? (
            <div className="grid gap-3">
              <p>
                {title[pending.action]} · Confirmation pending. Do not take or
                move cash again.
              </p>
              <span className="break-all text-xs">{pending.key}</span>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await request<RegisterReceipt>({
                      action: "recover",
                      key: pending.key,
                    });
                    setHistory({ last: r });
                    showResult(r);
                  })
                }
              >
                Check original operation
              </Button>
            </div>
          ) : result ? (
            <>
              {receipt(result)}
              <Button
                disabled={busy}
                onClick={() => {
                  reset();
                  void run(refresh);
                }}
              >
                Done
              </Button>
            </>
          ) : !status ? (
            <Button disabled={busy} onClick={() => void run(refresh)}>
              Refresh register
            </Button>
          ) : (
            <>
              {shift && (
                <p className="rounded-md bg-muted px-3 py-2">
                  {blind || shift.expectedCash == null
                    ? "Blind count · enter the physical count"
                    : "Expected cash " + format(shift.expectedCash)}
                </p>
              )}
              {stopClose && blockers && <div role="alert" className="grid gap-2 text-sm">
                <p>Closing paused. The server reports {blockers.offline} offline baskets and {blockers.payments} payments to resolve.
                  These can include items already listed on this counter.</p>
                <Button disabled={busy} variant="outline" onClick={()=>void run(refresh)}>Refresh register</Button>
              </div>}
              {blocked ? (
                <p>
                  Finish the current basket or payment before changing the
                  register.
                </p>
              ) : !action ? (
                <>
                  {!shift && rights?.open && (
                    <Button
                      disabled={busy || !status.drawers.length}
                      onClick={() => reset("open")}
                    >
                      Open shift
                    </Button>
                  )}
                  {!shift && !status.drawers.length && (
                    <p>No available drawer. Check access and active shifts.</p>
                  )}
                  {shift && (
                    <div className="grid grid-cols-2 gap-2">
                      {rights?.cash &&
                        (["cash_in", "cash_out"] as const).map((a) => (
                          <Button
                            key={a}
                            disabled={busy}
                            onClick={() => reset(a)}
                          >
                            {title[a]}
                          </Button>
                        ))}
                      {rights?.customer && (
                        <Button
                          disabled={busy}
                          onClick={() => reset("customer")}
                        >
                          New customer
                        </Button>
                      )}
                      {rights?.collect && (
                        <Button
                          disabled={busy}
                          onClick={() => reset("collect")}
                        >
                          Collect due
                        </Button>
                      )}
                      {rights?.close && (
                        <Button
                          variant="outline"
                          disabled={busy || stopClose}
                          onClick={() => reset("close")}
                        >
                          Close shift
                        </Button>
                      )}
                    </div>
                  )}
                  {status.approval && (
                    <p>
                      Cash movements require manager approval. Use the staffed
                      web register.
                    </p>
                  )}
                  {history.last && (
                    <>
                      <p className="text-xs font-medium">
                        Last register action
                      </p>
                      {receipt(history.last)}
                    </>
                  )}
                </>
              ) : (
                <>
                  {action === "open" && (
                    <label>
                      Drawer
                      <select
                        className={inputClass}
                        value={drawer}
                        onChange={(e) => setDrawer(Number(e.target.value))}
                      >
                        {status.drawers.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {action === "collect" && !invoice ? (
                    <>
                      <label>
                        Invoice, name or phone
                        <input
                          className={inputClass}
                          value={text}
                          disabled={busy}
                          maxLength={90}
                          onChange={(e) => {
                            setText(e.target.value);
                            setInvoices([]);
                          }}
                        />
                      </label>
                      <Button
                        disabled={busy || text.trim().length < 2}
                        onClick={() =>
                          void run(async () => {
                            const rows = await request<InvoiceDue[]>({
                              action: "invoices",
                              query: text.trim(),
                            });
                            setInvoices(rows);
                            if (!rows.length)
                              setError(
                                "No outstanding invoice at this branch.",
                              );
                          })
                        }
                      >
                        Find invoices
                      </Button>
                      {rights?.collectBatch && (
                        <p className="text-sm text-muted-foreground">
                          Search by name or phone to collect several invoices
                          for one customer. Select the invoice to pay first.
                        </p>
                      )}
                      {invoices.map((i) => (
                        <Button
                          variant="outline"
                          key={i.saleId}
                          disabled={busy}
                          className="h-auto whitespace-normal"
                          onClick={() => pick([i])}
                        >
                          {i.invoice} · {i.name} · {i.suffix} · Due{" "}
                          {format(i.balance)}
                        </Button>
                      ))}
                    </>
                  ) : (
                    <>
                      {invoice && (
                        <div className="rounded-md border p-3 text-sm">
                          <p className="font-semibold">
                            {invoice.name} · {invoice.suffix}
                          </p>
                          {selected.map((line, i) => (
                            <p key={line.saleId}>
                              {i + 1}. {line.invoice} · Due{" "}
                              {format(line.balance)}
                            </p>
                          ))}
                          {selected.length === 1 ? (
                            <p>
                              Take exact cash. Remaining{" "}
                              {format(
                                invoice.balance - (collection?.amount ?? 0),
                              )}
                            </p>
                          ) : (
                            <p>
                              Due{" "}
                              {format(
                                selected.reduce(
                                  (sum, line) => sum + line.balance,
                                  0,
                                ),
                              )}
                              . Take exact cash in this order. Only the last
                              invoice may be partially paid.
                            </p>
                          )}
                          <div className="mt-2 grid gap-2">
                            {!!more.length && (
                              <Button
                                disabled={busy}
                                variant="outline"
                                onClick={() => setAdding(!adding)}
                              >
                                {adding
                                  ? "Cancel adding"
                                  : "Add another invoice"}
                              </Button>
                            )}
                            {adding &&
                              more.map((line) => (
                                <Button
                                  variant="outline"
                                  key={line.saleId}
                                  disabled={busy}
                                  onClick={() => pick([...selected, line])}
                                >
                                  Add {line.invoice} · Due{" "}
                                  {format(line.balance)}
                                </Button>
                              ))}
                            {selected.length > 1 && (
                              <Button
                                variant="outline"
                                disabled={busy}
                                onClick={() => pick(selected.slice(0, -1))}
                              >
                                Remove last invoice
                              </Button>
                            )}
                            <Button
                              variant="outline"
                              disabled={busy}
                              onClick={() => pick([])}
                            >
                              Change selection
                            </Button>
                          </div>
                        </div>
                      )}
                      {(action==="open" || action==="close") && !!values?.length && <>
                        <Button variant="outline" disabled={busy} onClick={()=>{
                          setAmount(""); setCounts(counts ? undefined : {});
                        }}>
                          {counts ? "Enter cash total instead" : "Count denominations"}
                        </Button>
                        {counts && <fieldset disabled={busy} className="grid gap-2">
                          <legend className="mb-1">Count notes and coins · leave unused values blank</legend>
                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                            {values.map(value=><label key={value} className="text-sm">
                              Count × {format(value)}
                              <input inputMode="numeric" className={inputClass}
                                value={counts[value] ?? ""}
                                onChange={event=>setCounts({...counts,[value]:event.target.value})}/>
                            </label>)}
                          </div>
                          <p role="status">{valid ? "Sheet total "+format(number) : "Enter whole counts. Enter 0 for an empty drawer."}</p>
                        </fieldset>}
                      </>}
                      {action !== "customer" && !counts && (
                        <label>
                          {action === "close"
                            ? "Counted cash"
                            : action === "open"
                              ? "Opening cash"
                              : "Amount"}
                          <input
                            className={inputClass}
                            inputMode="decimal"
                            value={amount}
                            onChange={(e) => setAmount(e.target.value)}
                          />
                        </label>
                      )}
                      {action==="close" && <>
                        {difference!==undefined && <p role="status">
                          {difference===0 ? "Count matches" : (difference>0?"Over by ":"Short by ")+format(Math.abs(difference))}
                        </p>}
                        {status.denominationCounts && <label>
                          Closing notes (optional)
                          <input disabled={busy} className={inputClass} maxLength={500}
                            value={notes} onChange={event=>setNotes(event.target.value)}/>
                        </label>}
                      </>}
                      {(action === "cash_in" ||
                        action === "cash_out" ||
                        action === "customer") && (
                        <label>
                          {action === "customer" ? "Customer name" : "Reason"}
                          <input
                            className={inputClass}
                            value={text}
                            maxLength={120}
                            onChange={(e) => setText(e.target.value)}
                          />
                        </label>
                      )}
                      {action === "customer" && (
                        <label>
                          Phone
                          <input
                            className={inputClass}
                            type="tel"
                            maxLength={19}
                            value={phone}
                            onChange={(e) => setPhone(e.target.value)}
                          />
                        </label>
                      )}
                      {allocations && !adding && (
                        <div
                          className="grid gap-1 rounded-md border p-3 text-sm"
                          aria-live="polite"
                        >
                          <p className="font-semibold">
                            Review cash allocation · {format(number)}
                          </p>
                          {allocations.map((line, i) => (
                            <p key={line.saleId}>
                              {selected[i]?.invoice} · Pay {format(line.amount)}{" "}
                              · Remaining {format(line.balance - line.amount)}
                            </p>
                          ))}
                        </div>
                      )}
                      <Button disabled={busy || !ready} onClick={send}>
                        Confirm {title[action].toLowerCase()}
                      </Button>
                    </>
                  )}
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => reset()}
                  >
                    Back
                  </Button>
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

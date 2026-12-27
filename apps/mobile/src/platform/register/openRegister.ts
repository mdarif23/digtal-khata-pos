import * as Crypto from "expo-crypto";
import { DeviceAccessDenied, updateJournalClear, type DeviceSnapshot, type CashCount } from "@ezpos/pos-core";
import { basketDraft } from "../basketDraft";
import type { Database } from "../counts";
import { journal, type Shift, type Status } from "../cash";
import { allowances, ticketScope } from "../allowances";
import { offices } from "../office";
import { stocks } from "../stock";
import { trades } from "../trade";
import { registerOperations } from "../registerOperations";
import { phoneCounter } from "../counter";
import { RateLimited, syncThrottle } from "../syncThrottle";
import { active, registerCall } from "../session/device";
import { clock, Rejected, Unreachable } from "../session/transport";
import { registerLookup } from "./lookup";
import { registerTenders } from "./tenders";
import { endHardwareSession, hardwareSession, registerHardware } from "./hardware";
import { AppState } from "react-native";
import { registerOffline } from "./offline";

export function openRegister(
  db: Database,
  s: DeviceSnapshot,
  scope: string,
  started: number,
  disconnected: boolean,
) {
  const local = journal(db, scope);
  const ledger = allowances(db, scope, ticketScope(s));
  const attemptSync = syncThrottle(db, scope);

  if (!disconnected) {
    active.scope = scope;
    active.shift = 0;
    clock.anchor(started, s.issuedAt, s.expiresAt);
  }
  endHardwareSession();
  const sameSession = hardwareSession();
  const hardwareReady = () => sameSession() && !disconnected && active.scope === scope &&
    AppState.currentState === "active" && !local.state();
  const call = registerCall(scope, hardwareReady);
  const office = offices(
    db, scope, () => Crypto.randomUUID(),
    <T>(body:unknown)=>call<T>("office",body),
    (e)=>e instanceof Rejected,
    ():boolean=>!!local.state() || !!operations.read().pending || !!trade.read().pending || !!stock.read().pending ||
      ledger.list().some(r=>r.state!=="confirmed"&&r.state!=="ready"),
  );
  const stock = stocks(
    db, scope, () => Crypto.randomUUID(),
    <T>(body:unknown)=>call<T>("stock", body),
    (e) => e instanceof Rejected,
    ():boolean=>!!office.read().pending || !!local.state() || !!operations.read().pending || !!trade.read().pending ||
      ledger.list().some(r=>r.state!=="confirmed"),
  );
  const trade = trades(
    db,
    scope,
    () => Crypto.randomUUID(),
    <T>(body: unknown) => call<T>("trade", body),
    (e) => e instanceof Rejected || e instanceof DeviceAccessDenied,
    (): boolean =>
      !!office.read().pending ||
      !!stock.read().pending ||
      !!local.state() ||
      !!operations.read().pending ||
      ledger
        .list()
        .some((r) => r.state !== "confirmed" && r.state !== "ready"),
  );
  const operations = registerOperations(
    db,
    scope,
    () => Crypto.randomUUID(),
    <T>(body: unknown) => {
      office.clear();
      stock.clear();
      trade.clear();
      return call<T>("operations", body);
    },
    (e) => e instanceof Rejected || e instanceof DeviceAccessDenied,
  );
  const counter = phoneCounter(
    db, scope, () => Crypto.randomUUID(),
    (body) => {
      office.clear();
      stock.clear();
      trade.clear();
      return call("assist", body);
    },
    (e) => e instanceof Rejected,
  );
  const draft = basketDraft(db, scope);
  if (
    disconnected &&
    !ledger.list().length &&
    !local.state() &&
    !office.read().pending &&
    !stock.read().pending &&
    !trade.read().pending &&
    !operations.read().pending
  )
    throw new Unreachable("Reconnect to your assigned server.");
  let registerEnabled = false;
  let trackingEnabled = false;
  let lastClosed: Status | undefined;
  let closedAt = 0;
  const current = async () => {
    lastClosed = undefined;
    const status = await call<Status>("till");
    if (status.shift === null && Array.isArray(status.drawers) &&
        (status.blockers === undefined || (status.blockers?.offline === 0 && status.blockers?.payments === 0))) {
      lastClosed = status;
      closedAt = Date.now();
    }
    registerEnabled = !!status.registerOperations;
    trackingEnabled = !!status.tracking;
    if (active.scope === scope) active.shift = status.shift?.id ?? 0;
    return status;
  };
  const clear = () => {
    office.clear();
    stock.clear();
    trade.clear();
    operations.clear();
  };
  return {
    terminalId: s.terminalId!,
    hardware: registerHardware(call, s.terminalId!, () => Crypto.randomUUID(),
      hardwareReady, local.recent, undefined,
      error => error instanceof Rejected || error instanceof DeviceAccessDenied || error instanceof RateLimited),
    canChooseCustomer: s.permissions.includes("customers.view"),
    current,
    updateClear: (status?: Status) => !!status && status === lastClosed && !disconnected &&
      active.scope === scope && active.shift === 0 && Date.now() >= closedAt && Date.now() - closedAt < 60000 &&
      updateJournalClear(db, "android-arm64"),
    disconnected,
    counter,
    draft,
    office,
    desk: {key:()=>Crypto.randomUUID(),send:<T>(body:unknown)=>call<T>("desk",body)},
    stock,
    trade,
    operations,
    ...registerOffline({ s, scope, call, local, clear, ledger, attemptSync }),
    pending: local.state,
    last: local.last,
    recent: local.recent,
    baskets: <T>(body: unknown) => {
      if (disconnected || local.state() || operations.read().pending || stock.read().pending ||
          trade.read().pending || office.read().pending ||
          ledger.list().some(r => r.state !== "confirmed" && r.state !== "ready"))
        throw Error("Reconnect and check pending transactions first.");
      // Saved baskets own their recovery on the server. Retire a matching
      // local draft before submitting the first write, even if its reply is lost.
      if (body && typeof body === "object" && "action" in body &&
          (body.action === "hold" || body.action === "quote")) draft.clear();
      return call<T>("baskets",body);
    },
    open: (drawer: number, amount: number, denominations?: CashCount[]) => {
      lastClosed = undefined;
      if (local.state()) throw Error("Check payment first.");
      clear();
      if (registerEnabled)
        return operations.write({ action: "open", drawer, amount, ...(denominations && {denominations}) });
      return call<Shift>("open", { drawer, amount, ...(denominations && {denominations}) });
    },
    close: (shiftId: number, counted: number, denominations?: CashCount[], note?: string, closeWindow?: string) => {
      if (local.state() || counter.read().pending) throw Error("Check outstanding activity first.");
      if (ledger.list().some((r) => r.state !== "confirmed"))
        throw Error("Reconcile offline baskets before closing.");
      clear();
      const details = {
        ...(denominations && {denominations}),
        ...(note?.trim() && {notes: note.trim()}),
        ...(closeWindow && {closeWindow}),
      };
      if (registerEnabled)
        return operations
          .write({ action: "close", shiftId, amount: counted, ...details })
          .then((r) => ({
            countedCash: r.amount!,
            difference: r.difference!,
          }));
      return call<Shift>("close", {
        shiftId,
        counted,
        ...details,
        key: Crypto.randomUUID(),
      });
    },
    ...registerLookup(call, () => trackingEnabled),
    quickKeys: (shiftId:number,tiles?:import("../quickKeys").QuickKey[])=>
      call<import("../quickKeys").QuickKey[]>("quick",tiles ? {action:"saveQuick",shiftId,tiles} : {action:"keys",shiftId}),
    ...registerTenders(call, local, clear, (e) =>
      e instanceof Rejected ? (e.expired ? "expired" : "rejected") : undefined,
    ),
  };
}

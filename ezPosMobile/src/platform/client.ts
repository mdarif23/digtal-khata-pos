import { isRunningInExpoGo } from "expo";
import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import { fetch } from "expo/fetch";
import { openDatabaseSync } from "expo-sqlite";
import {
  DeviceAccessDenied,
  InstalledSession,
  type DeviceVault,
  type DeviceTransport,
  type CashCount,
} from "@ezpos/pos-core";
import { basketDraft } from "./basketDraft";
import { counts, countScope, type Product } from "./counts";
import {
  cashScope,
  journal,
  type Variant,
  type Customer,
  type Shift,
  type Status,
  type Row,
  type Quote,
  type Receipt,
  type Pending,
} from "./cash";
import {
  allowances,
  ticketScope,
  trustedClock,
  type Basket,
  type Ticket,
  reconcile,
} from "./allowances";
import { offices } from "./office";
import { stocks } from "./stock";
import { trades } from "./trade";
import { registerOperations } from "./registerOperations";
import { phoneCounter } from "./counter";
import { encodeKey, target } from "./target";
import { RateLimited, syncThrottle } from "./syncThrottle";

export type Branch = {
  businessId: number;
  business: string;
  locationId: number;
  branch: string;
  checkout?: boolean;
  canSetup?: boolean;
};
type Order = {
  invoice: string;
  channel: string;
  payment: string;
  fulfillment: string;
  status: string;
  total: string;
};
export type Overview = Branch & {
  currency: string;
  timezone: string;
  day: string;
  refreshedAt: string;
  sales: string | null;
  profit: string | null;
  dues: string | null;
  low: string | null;
  out: string | null;
  orders: Order[] | null;
  inventory: boolean;
};
type Login = { email: string; password: string };
type Stored = NonNullable<Awaited<ReturnType<DeviceVault["read"]>>>;
type Installation = Awaited<ReturnType<DeviceVault["installation"]>>;

const sessionKey = "ezpos.reader.session.v1";
const installationKey = "ezpos.reader.device.v1";
const config = process.env.EXPO_PUBLIC_EZPOS_ORIGIN ?? "";
export const server = () => target(config, __DEV__ || isRunningInExpoGo());
let token = "";
const clock = trustedClock();
class Unreachable extends Error {}
let activeScope = "";
let activeShift = 0;
const vault: DeviceVault = {
  async installation() {
    const old = await SecureStore.getItemAsync(installationKey);
    if (old) return JSON.parse(old) as Installation;
    const value = {
      platform: "android" as const,
      installationId: Crypto.randomUUID(),
      installationKey: encodeKey(await Crypto.getRandomBytesAsync(32)),
    };
    await SecureStore.setItemAsync(installationKey, JSON.stringify(value));
    return value;
  },
  async read() {
    const old = await SecureStore.getItemAsync(sessionKey);
    return old ? { ...(JSON.parse(old) as Stored), accessToken: token } : null;
  },
  async replace(value) {
    token = "";
    if (!value) return SecureStore.deleteItemAsync(sessionKey);
    await SecureStore.setItemAsync(
      sessionKey,
      JSON.stringify({ ...value, accessToken: "" }),
    );
    token = value.accessToken;
  },
};

export class Rejected extends Error {
  readonly expired: boolean;
  constructor(message: string, expired = false) {
    super(message);
    this.expired = expired;
  }
}
async function request<T>(
  path: string,
  body?: unknown,
  bearer?: string,
): Promise<T> {
  const url = server() + "/api/auth/device/" + path;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      redirect: "error",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (response.status === 429)
      throw new RateLimited(response.headers.get("Retry-After"), response.headers.get("Date"));
    if ((path === "android/customer" || path === "baskets" || path === "stock" || path === "desk" || path === "office" || path === "trade") && response.status === 403)
      throw new Rejected(
        (await response.json()).message || "Check permissions.",
      );
    if (response.status === 401 || response.status === 403) {
      clock.reset();
      throw new DeviceAccessDenied("Verify your sign-in and branch access.");
    }
    if ([400, 404, 409, 422].includes(response.status)) {
      const error = await response.json();
      throw new Rejected(
        error.message || "Review the request.",
        path === "android/pay" && error.code === "ANDROID_QUOTE_EXPIRED",
      );
    }
    if (!response.ok) throw Error("Unavailable");
    return (await response.json()).data as T;
  } catch (error) {
    if (error instanceof DeviceAccessDenied || error instanceof Rejected || error instanceof RateLimited)
      throw error;
    throw new Unreachable(
      "Could not reach the assigned server. Check your connection and retry.",
    );
  } finally {
    clearTimeout(timer);
  }
}

const transport: DeviceTransport = {
  get origin() {
    return server();
  },
  login: (body) => request("login", body),
  refresh: (body) => request("refresh", body),
  logout: (body) => request("logout", body),
};
const session = new InstalledSession(vault, transport, Date.now);
export const branches = (login: Login) =>
  request<Branch[]>("android/branches", login);
export async function signOut() {
  clock.reset();
  activeScope = "";
  activeShift = 0;
  const stored = await vault.read();
  if (!stored) return;
  if (stored.origin !== server()) return vault.replace(null);
  await session.logout();
}

let db: ReturnType<typeof openDatabaseSync> | undefined;
export type Mode = "reader" | "setup" | { terminalId: number; code?: string };
export async function connect(choice?: {
  branch: Branch;
  login: Login;
  mode: Mode;
}) {
  if (!choice && !(await vault.read())) return null;
  async function login({ branch, login, mode }: NonNullable<typeof choice>) {
    const target = {
      businessId: branch.businessId,
      locationId: branch.locationId,
    };
    const assignment =
      mode === "setup"
        ? await request<{ terminalId: number; code?: string }>(
            "android/setup",
            {
              ...login,
              ...target,
              ...(await vault.installation()),
            },
          )
        : mode === "reader"
          ? null
          : mode;
    return session.signIn(
      { ...target, terminalId: assignment?.terminalId ?? null },
      { ...login, ...(assignment?.code ? { code: assignment.code } : {}) },
    );
  }
  const started = performance.now();
  let disconnected = false;
  const s = choice
    ? await login(choice)
    : await session.refresh().catch(async (error) => {
        const stored = await vault.read();
        if (!(error instanceof Unreachable || error instanceof RateLimited) || !stored?.snapshot.terminalId)
          throw error;
        const cached = await session.offline(stored.snapshot);
        disconnected = true;
        return cached;
      });
  const bearer = token;
  const summary: Overview = disconnected
    ? {
        businessId: s.businessId,
        locationId: s.locationId,
        business: "Business #" + s.businessId,
        branch: "Branch " + s.locationId,
        currency: "BDT",
        timezone: "Asia/Dhaka",
        day: "",
        refreshedAt: new Date(s.issuedAt).toISOString(),
        sales: null,
        profit: null,
        dues: null,
        low: null,
        out: null,
        orders: null,
        inventory: false,
      }
    : await request<Overview>("android/overview", undefined, bearer);
  if (
    summary.businessId !== s.businessId ||
    summary.locationId !== s.locationId
  )
    throw new DeviceAccessDenied("Branch changed. Sign in again.");
  const scope = s.terminalId ? cashScope(server(), s) : countScope(server(), s);
  function register() {
    const local = journal((db ??= openDatabaseSync("ezpos-counts.db")), scope);
    const ledger = allowances(db!, scope, ticketScope(s));
    const attemptSync = syncThrottle(db!, scope);

    if (!disconnected) {
      activeScope = scope;
      activeShift = 0;
      clock.anchor(started, s.issuedAt, s.expiresAt);
    }
    const call = async <T>(path: string, body?: unknown): Promise<T> => {
      const stored = await vault.read();
      if (
        !stored ||
        stored.origin !== server() ||
        cashScope(server(), stored.snapshot) !== scope
      )
        throw new DeviceAccessDenied("Return to the original account.");
      if (!token || Date.now() - stored.checked >= 8 * 60_000)
        await session.refresh();
      return request<T>(
        path === "baskets" || path === "operations" || path === "stock" || path === "desk" || path === "office" || path === "trade" ? path : "android/" + path,
        body,
        token,
      );
    };
    const office = offices(
      db!, scope, () => Crypto.randomUUID(),
      <T>(body:unknown)=>call<T>("office",body),
      (e)=>e instanceof Rejected,
      ():boolean=>!!local.state() || !!operations.read().pending || !!trade.read().pending || !!stock.read().pending ||
        ledger.list().some(r=>r.state!=="confirmed"&&r.state!=="ready"),
    );
    const stock = stocks(
      db!, scope, () => Crypto.randomUUID(),
      <T>(body:unknown)=>call<T>("stock", body),
      (e) => e instanceof Rejected,
      ():boolean=>!!office.read().pending || !!local.state() || !!operations.read().pending || !!trade.read().pending ||
        ledger.list().some(r=>r.state!=="confirmed"),
    );
    const trade = trades(
      db!,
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
      db!,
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
      db!, scope, () => Crypto.randomUUID(),
      (body) => {
        office.clear();
        stock.clear();
        trade.clear();
        return call("assist", body);
      },
      (e) => e instanceof Rejected,
    );
    const draft = basketDraft(db!, scope);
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
    const current = async () => {
      const status = await call<Status>("till");
      registerEnabled = !!status.registerOperations;
      trackingEnabled = !!status.tracking;
      if (activeScope === scope) activeShift = status.shift?.id ?? 0;
      return status;
    };
    async function prepare(order: Basket, first: boolean) {
      const before = performance.now();
      try {
        const ticket = await call<
          Ticket | { key: string; state: "cancelled"; scope: string }
        >(first ? "reserve" : "recover", order);
        if (ticket.key !== order.key || ticket.scope !== ticketScope(s))
          throw Error("Check the original reservation.");
        if ("state" in ticket) {
          if (first || ticket.state !== "cancelled")
            throw Error("Check the original reservation.");
          ledger.rejectRequest(order.key);
          throw new Rejected(
            "Basket was never reserved. Create a new basket.",
            false,
          );
        }
        ledger.accept(ticket);
        if (activeScope === scope && activeShift === order.shiftId)
          clock.anchor(before, ticket.verified, s.expiresAt);
      } catch (error) {
        if (
          first &&
          (error instanceof Rejected || error instanceof DeviceAccessDenied)
        )
          ledger.rejectRequest(order.key);
        throw error;
      }
    }
    const sendQueue = () =>
      reconcile(
        ledger,
        (order) => prepare(order, false),
        call,
        (error) => error instanceof Rejected,
      );
    let sending: Promise<void> | undefined;
    let writing = false;
    async function pay(p: Pending, first: boolean) {
      if (writing) throw Error("Check the current payment.");
      writing = true;
      try {
        const result = await call<Receipt>("pay", {
          value: p.value,
          signature: p.signature,
          cash: p.cash,
        });
        local.confirm(result);
        return result;
      } catch (e) {
        if (e instanceof Rejected && (first || e.expired)) local.reject(p.key);
        throw e;
      } finally {
        writing = false;
      }
    }
    return {
      terminalId: s.terminalId!,
      canChooseCustomer: s.permissions.includes("customers.view"),
      current,
      disconnected,
      counter,
      draft,
      office,
      desk: {key:()=>Crypto.randomUUID(),send:<T>(body:unknown)=>call<T>("desk",body)},
      stock,
      trade,
      operations,
      slots: ledger.list,
      reserve: async (shiftId: number, rows: Row[]) => {
        office.clear();
        stock.clear();
        trade.clear();
        operations.clear();
        if (local.state() || rows.some((r) => r.unit.id !== null || r.batchId || r.serialNumbers || r.discount || r.soldByWeight || r.priceOverride || !Number.isInteger(r.quantity)))
          throw Error("Only whole base units qualify.");
        const order: Basket = {
          pricingVersion: 2,
          key: Crypto.randomUUID(),
          shiftId,
          items: rows.map((r) => ({
            variantId: r.variantId,
            quantity: r.quantity,
          })),
        };
        await attemptSync(async () => {
          ledger.begin(order);
          await prepare(order, true);
        });
      },
      sync: () =>
        (sending ??= attemptSync(sendQueue).finally(() => {
          sending = undefined;
        })),
      surrender: ledger.surrender,
      available: (ticket: Ticket) => {
        if (activeScope !== scope || activeShift !== ticket.shiftId)
          return false;
        try {
          const now = clock.now();
          return now >= ticket.issued && now < ticket.expires;
        } catch {
          return false;
        }
      },
      offlineCash: async (key: string, cash: number) => {
        office.clear();
        stock.clear();
        trade.clear();
        operations.clear();
        const ticket = ledger.list().find((r) => r.key === key)?.ticket;
        if (
          local.state() ||
          !ticket ||
          activeScope !== scope ||
          activeShift !== ticket.shiftId
        )
          throw Error("Reconnect to verify the original register and shift.");
        const access = await session.offline(s);
        if (
          !access.permissions.includes("pos.create_sale") ||
          !access.permissions.includes("products.view")
        )
          throw new DeviceAccessDenied("Verify cashier permissions.");
        ledger.sell(key, cash, clock.now);
      },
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
        if (local.state()) throw Error("Check payment first.");
        office.clear();
        stock.clear();
        trade.clear();
        operations.clear();
        if (registerEnabled)
          return operations.write({ action: "open", drawer, amount, ...(denominations && {denominations}) });
        return call<Shift>("open", { drawer, amount, ...(denominations && {denominations}) });
      },
      close: (shiftId: number, counted: number, denominations?: CashCount[], note?: string, closeWindow?: string) => {
        if (local.state() || counter.read().pending) throw Error("Check outstanding activity first.");
        if (ledger.list().some((r) => r.state !== "confirmed"))
          throw Error("Reconcile offline baskets before closing.");
        office.clear();
        stock.clear();
        trade.clear();
        operations.clear();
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
      tracking: (variantId:number,kind:"batch"|"serial",q:string,after:number) =>
        call<{items:import("./cash").TrackingChoice[];more:boolean}>("tracking",{variantId,kind,q,after}),
      catalog: (q: string, scan = false, after = 0) =>
        call<{ items: Variant[]; more: boolean }>(
          "catalog?" +
            (scan ? "scan" : "q") +
            "=" +
            encodeURIComponent(q.trim()) +
            "&after=" +
            after + (trackingEnabled ? "&tracked=1" : ""),
        ),
      quickKeys: (shiftId:number,tiles?:import("./quickKeys").QuickKey[])=>
        call<import("./quickKeys").QuickKey[]>("quick",tiles ? {action:"saveQuick",shiftId,tiles} : {action:"keys",shiftId}),
      quickItem: (shiftId:number,variantId:number)=>call<Variant>("quick",{action:"pick",shiftId,variantId}),
      customerDetails: (customerId:number,shiftId:number,before?:number) =>
        call<import("./cash").CustomerDetails>("customer",{customerId,shiftId,before}),
      repeatProduct: (customerId:number,shiftId:number,variantId:number) =>
        call<Variant>("customer",{customerId,shiftId,variantId}),
      customers: (q: string) =>
        call<Customer[]>("customers?q=" + encodeURIComponent(q.trim())),
      bundles: (shiftId:number) => call<import("@ezpos/pos-core").BundleOffer[]>("bundles",{shiftId}),
      zones: (shiftId:number) => call<import("./cash").DeliveryZone[]>("delivery-zones",{shiftId}),
      quote: (shiftId: number, customerId: number | null, rows: Row[], pricing:import("@ezpos/pos-core").BasketPricing={},extras:import("./cash").SaleExtras={}) =>
        call<Quote>("quote", {
          ...extras,
          ...pricing,
          shiftId,
          customerId,
          items: rows.map((r) => ({
            variantId: r.variantId,
            quantity: r.quantity,
            uomConversionId: r.unit.id,
            ...(r.unit.id && (r.batchId || r.serialNumbers?.length) && {trackedPackSize:r.unit.factor}),
            ...(r.priceOverride && {priceOverride:r.priceOverride}),
            ...(r.discount ? {discount:r.discount} : {}),
            ...(r.batchId ? {batchId:r.batchId} : {}),
            ...(r.batchScan && {batchScan:r.batchScan}),
            ...(r.serialNumbers ? {serialNumbers:r.serialNumbers} : {}),
          })),
        }),
      charge: (quote: Quote, cash: number) => {
        office.clear();
        stock.clear();
        trade.clear();
        operations.clear();
        return pay(local.freeze(quote, cash), true);
      },
      retry: () => {
        const p = local.state();
        if (!p) throw Error("Check the saved receipt.");
        return pay(p, false);
      },
    };
  }
  return {
    summary,
    register: s.terminalId ? register() : null,
    drafts:
      !s.terminalId && summary.inventory
        ? counts((db ??= openDatabaseSync("ezpos-counts.db")), scope)
        : null,
    search: (text: string, scan: boolean, after = 0) =>
      request<{ items: Product[]; more: boolean }>(
        "android/products?" +
          (scan ? "barcode" : "q") +
          "=" +
          encodeURIComponent(text.trim()) +
          "&after=" +
          after,
        undefined,
        bearer,
      ),
  };
}
export type Reader = NonNullable<Awaited<ReturnType<typeof connect>>>;

import type { Journal } from "./journal";
import { journals } from "./features/history";
import { checkoutRoute, freezePayment } from "./features/checkout";
import { denied, json } from "./response";
import { RegisterSession } from "./features/device";
import { offlineOperation } from "./features/offline-cash";
export { login, validOrigin } from "./features/device";

// One instance per installation. Connected and offline writes share the
// same lock, including through the last journal update after a network call.
export class Register {
  private readonly session: RegisterSession;
  private busy = false;
  constructor(folder: string, readonly db: Journal) {
    this.session = new RegisterSession(folder, db);
  }

  get ready() { return this.session.ready; }
  info() { return { ...this.session.info(), ...this.db.summary() }; }
  setPrinter(printer: string, width: 58 | 80) { return this.session.setPrinter(printer, width); }
  private get identity() { return this.session.identity; }
  get scope() { return this.session.scope; }
  get terminal() { return this.session.terminal; }
  get tracking() { return this.identity?.tracking === true; }
  get customerLookup() { return this.identity?.customerLookup === true; }
  get advanced() { return this.identity?.advanced === true; }
  get delivery() { return this.identity?.delivery === true; }
  get pricing() { return this.identity?.pricing === true; }
  get baskets() { return this.identity?.baskets === true; }
  get deskTools() { return this.identity?.deskTools === true; }
  get officeTools() { return !!this.identity && (!!this.identity.officeTools || !!journals(this.db, this.scope).office.read().pending); }
  get stockTools() { return !!this.identity && (!!this.identity.stockTools || !!journals(this.db, this.scope).stock.read().pending); }
  get tradePending() { return !!this.identity && !!journals(this.db, this.scope).trade.read().pending; }
  get tradeTools() { return !!this.identity && (!!this.identity.trade || this.tradePending); }
  get cashTools() { return !!this.identity && (!!this.identity.registerOperations || !!journals(this.db, this.scope).operations.read().pending); }
  get counter() { return this.identity?.counter; }
  get locked() { return !this.identity; }

  async unlock(raw?: unknown) {
    if (!await this.ready) throw Error("Check protected storage.");
    if (this.busy || this.identity) throw Error("Register is busy.");
    this.busy = true;
    try { await this.session.unlock(raw); }
    finally { this.busy = false; }
  }
  async lock() {
    if (this.busy) throw Error("Check the payment before leaving.");
    await this.session.lock();
  }

  get offlineEnabled() {
    return !!this.identity && (!!this.identity.offlineCash || this.db.hasOffline(this.scope));
  }
  async offline(raw: unknown) {
    if (!this.offlineEnabled) throw Error("Offline pilot unavailable.");
    const operation = offlineOperation(this.db, this.session, raw);
    if ("items" in operation) return operation.items;
    if (this.busy) throw Error("Check the previous operation.");
    this.busy = true;
    try { return await operation.run(); }
    finally { this.busy = false; }
  }

  async freeze(record: unknown, cart: unknown[]) {
    if (this.busy) throw Error("Wait for the register.");
    this.busy = true;
    try {
      await freezePayment(this.db, this, this.session.snapshot, this.identity!, record, cart, () =>
        this.session.send("/sessions/current"));
    } finally { this.busy = false; }
  }
  async api(req: Request, url: URL) {
    if (!this.identity || !this.session.authenticated) return denied("Sign in again.", 401);
    const path = url.pathname.slice(4);
    const post = req.method === "POST";
    if (!post && req.method !== "GET") return denied("Unavailable in this pilot.");
    if (post && path === "/auth/refresh") {
      // Access and refresh secrets never cross into the React renderer.
      await this.session.refresh();
      return json({ accessToken: "local-register" });
    }
    if (path === "/auth/me") return json(this.identity);
    if (path === "/auth/logout" && post) return json({ success: true });
    if (path === "/accessible-locations") return json({ data: [this.identity.location] });
    const route = checkoutRoute(this.db, this, path, post);
    if (route instanceof Response) return route;
    if (route.writing && this.busy) return denied("Check the previous operation.", 425);
    if (route.writing) this.busy = true;
    try {
      return await route.dispatch(req, url.search, (target, body, shift) =>
        this.session.send(target, body, shift));
    } finally { if (route.writing) this.busy = false; }
  }
}

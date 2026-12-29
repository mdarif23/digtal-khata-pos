import { DeviceAccessDenied, InstalledSession, offlineCash, type DeviceSnapshot, type DeviceTransport } from "@ezpos/pos-core";
import { z } from "zod";
import type { Journal } from "../../journal";
import { WindowsProfile, type ReceiptPaperSensor } from "./vault";
export { distinctPrinters, receiptPaperSensor, type ReceiptPaperSensor } from "./vault";

const id = z.number().int().positive().max(2147483647);
export const labelAccess = z.object({
  accessMode: z.literal("full"),
  user: z.object({ id }),
  location: z.object({ id }),
  terminalId: id,
  businesses: z.array(z.object({ businessId: id, permissions: z.array(z.string()) })),
}).refine(({ businesses }) => ["products.view", "products.print_labels"].every(
  permission => businesses[0]?.permissions.includes(permission),
));

export const login = z.object({
  origin: z.string().url().max(256), businessId: id, locationId: id, terminalId: id,
  email: z.string().email(), password: z.string().min(1).max(128), code: z.string().regex(/^[a-f0-9]{20}$/i).optional(),
  reconciled: z.literal(true)
}).strict();

export function validOrigin(input: string) {
  const url = new URL(input);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))))
    throw Error("Use the approved HTTPS server origin.");
  return url.origin;
}

type Identity = {
  user: { id: number };
  location: { id: number };
  terminalId: number;
  businesses: { businessId: number; permissions: readonly string[] }[];
  accessMode: string;
  counter?: unknown;
  tracking?: boolean;
  customerLookup?: boolean;
  advanced?: boolean;
  delivery?: boolean;
  pricing?: boolean;
  baskets?: boolean;
  deskTools?: boolean;
  officeTools?: boolean;
  stockTools?: boolean;
  trade?: boolean;
  registerOperations?: boolean;
  offlineCash?: boolean;
};

// Authentication and refresh happen in main. Consumers may send a scoped
// request or inspect the verified snapshot without handling bearer tokens.
export class RegisterSession {
  private readonly profile: WindowsProfile;
  private client?: InstalledSession;
  private refreshing?: Promise<void>;
  private current?: Identity;
  readonly clock = offlineCash.trustedClock();

  constructor(folder: string, db: Pick<Journal, "summary">, startup?: AbortSignal, private readonly customerOrigin?: string) {
    if (customerOrigin !== undefined &&
        (!customerOrigin.startsWith("https://") || validOrigin(customerOrigin) !== customerOrigin))
      throw Error("Invalid customer service address.");
    this.profile = new WindowsProfile(folder, db, startup);
    if (this.profile.target) {
      this.requireService(this.profile.target.origin);
      this.client = this.connect(this.profile.target.origin);
    }
  }

  // A saved pairing must never send credentials to a different server after an update.
  private requireService(origin: string) {
    if (this.customerOrigin !== undefined && origin !== this.customerOrigin)
      throw Error("Return to the original service.");
  }

  get ready() { return this.profile.ready; }
  get identity() { return this.current; }
  get authenticated() { return !!this.current && !!this.profile.session; }
  get snapshot() {
    if (!this.current || !this.profile.session) throw Error("Sign in to the original counter.");
    return this.profile.session.snapshot;
  }
  get scope() {
    const s = this.snapshot;
    return JSON.stringify([this.profile.target!.origin, s.destination, s.businessId, s.locationId, s.terminalId, s.installationId, s.userId]);
  }
  get terminal() { return this.profile.target?.terminalId; }
  info() { return { ...this.profile.info(), customerOrigin: this.customerOrigin }; }
  setPrinter(printer: string, width: 58 | 80, labelPrinter?: string, sensor?: ReceiptPaperSensor | null, autoDrawer?: boolean) {
    return this.profile.setPrinter(printer, width, labelPrinter, sensor, autoDrawer);
  }
  offline(snapshot: DeviceSnapshot) { return this.client!.offline(snapshot); }
  send(path: string, body?: unknown, shift?: number) {
    if (!this.current || !this.profile.target || !this.profile.session) throw new DeviceAccessDenied();
    return this.request(this.profile.target.origin, path, body, this.profile.session.accessToken, shift);
  }

  // Only the shift lookup and journal-backed offline operations can retry
  // here. Sales, printing and drawer commands never enter this path.
  async sendForCheckout(
    path: "/sessions/current" | `/auth/device/windows/${"reserve" | "upload" | "recover" | "resolve"}`,
    body?: unknown,
    reserving = false,
  ) {
    const scope = this.scope;
    const token = this.profile.session!.accessToken;
    const verify = () => {
      const user = this.current;
      if (scope !== this.scope || !user || user.accessMode !== "full" ||
          !user.businesses[0]?.permissions.includes("pos.create_sale") ||
          (reserving && !user.offlineCash)) throw new DeviceAccessDenied();
    };
    verify();
    let response = await this.send(path, body);
    if (response.status === 401) {
      // A parallel catalog refresh may already have rotated this token.
      if (this.refreshing || token === this.profile.session?.accessToken) await this.refresh();
      verify();
      response = await this.send(path, body);
    }
    if (response.status === 401 || response.status === 403) this.clock.reset();
    if (response.ok) verify();
    return response;
  }

  private async request(origin: string, path: string, body?: unknown, token?: string, shift?: number) {
    this.requireService(origin);
    const target = this.profile.target;
    return fetch(origin + "/api" + path, {
      method: body === undefined ? "GET" : "POST", redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/json", ...(shift ? { "X-Register-Session-Id": String(shift) } : {}), ...(token && target ? {
          Authorization: "Bearer " + token, "X-Business-Id": String(target.businessId),
          "X-Location-Id": String(target.locationId), "X-Terminal-Id": String(target.terminalId)
        } : {})
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  }
  private connect(origin: string) {
    const auth = async (path: string, body: unknown) => {
      const r = await this.request(origin, "/auth/device/" + path, body);
      if (r.status === 401 || r.status === 403) throw new DeviceAccessDenied();
      if (!r.ok) throw Error("Verify the server, counter and pairing code.");
      return (await r.json()).data;
    };
    const transport: DeviceTransport = { origin, login: v => auth("login", v), refresh: v => auth("refresh", v), logout: v => auth("logout", v) };
    return new InstalledSession(this.profile, transport, Date.now);
  }
  private async identify() {
    const target = this.profile.target!, s = this.profile.session!;
    const r = await this.request(target.origin, "/auth/device/register", undefined, s.accessToken);
    if (!r.ok) throw new DeviceAccessDenied();
    const profile = (await r.json()).data;
    if (profile.user.id !== s.snapshot.userId || profile.location.id !== target.locationId ||
      profile.terminalId !== target.terminalId || profile.businesses[0].businessId !== target.businessId)
      throw new DeviceAccessDenied();
    this.current = profile;
  }

  async unlock(raw?: unknown) {
    const start = performance.now();
    if (raw) {
      const { origin: input, businessId, locationId, terminalId, email, password, code } = login.parse(raw);
      const origin = validOrigin(input);
      this.requireService(origin);
      const target = { origin, businessId, locationId, terminalId };
      if (this.profile.target && JSON.stringify(target) !== JSON.stringify(this.profile.target))
        throw Error("Return to the original counter.");
      const profile = await this.request(origin, "/store/profile");
      if (!profile.ok || !(await profile.json()).windowsPilot) throw Error("Windows sign-in is paused.");
      if (this.profile.session) await this.client!.logout().catch(() => { });
      this.client = this.connect(origin);
      await this.client.signIn({ businessId, locationId, terminalId }, { email, password, ...(code ? { code } : {}) });
      this.profile.setTarget(target);
    } else await this.client!.refresh();
    await this.identify();
    const s = this.profile.session!.snapshot;
    this.clock.anchor(start, s.issuedAt, s.expiresAt);
  }

  async refresh() {
    if (!this.refreshing) this.refreshing = (async () => {
      try {
        await this.client!.refresh();
        await this.identify();
      } catch (error) {
        if (error instanceof DeviceAccessDenied) {
          this.clock.reset();
          this.current = undefined;
        }
        throw error;
      }
    })().finally(() => { this.refreshing = undefined; });
    await this.refreshing;
  }

  async lock() {
    this.clock.reset();
    this.current = undefined;
    if (this.profile.session) await this.client?.logout().catch(() => { });
  }
}

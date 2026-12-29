import * as SecureStore from "expo-secure-store";
import { rememberedTill } from "./rememberTill";
import { openDatabaseSync } from "expo-sqlite";
import { DeviceAccessDenied } from "@ezpos/pos-core";
import { counts, countScope, type Product } from "./counts";
import { cashScope } from "./cash";
import { RateLimited } from "./syncThrottle";
import { accessToken, vault } from "./session/vault";
import { session } from "./session/device";
import { Unreachable, request, server } from "./session/transport";
import { openRegister } from "./register/openRegister";

export { customer, Rejected, server } from "./session/transport";
export { signOut } from "./session/device";

export type Branch = {
  businessId: number;
  business: string;
  locationId: number;
  branch: string;
  checkout?: boolean;
  canSetup?: boolean;
  assignedTill?: number | null;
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
const tillKey = "ezpos.last.till.v1";
export async function branches(login: Login): Promise<Branch[]> {
  const rows = await request<Branch[]>("android/branches", login);
  const last = await SecureStore.getItemAsync(tillKey).catch(() => null);
  return rows.map(b => ({ ...b, assignedTill: rememberedTill(last, server(), b) }));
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
  const bearer = accessToken();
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
  if (s.terminalId && !disconnected) {
    const shortcut = JSON.stringify({ origin: server(), businessId: s.businessId, locationId: s.locationId, terminalId: s.terminalId });
    if (await SecureStore.getItemAsync(tillKey).catch(() => null) !== shortcut)
      await SecureStore.setItemAsync(tillKey, shortcut).catch(() => {});
  }
  const scope = s.terminalId ? cashScope(server(), s) : countScope(server(), s);
  return {
    summary,
    register: s.terminalId
      ? openRegister((db ??= openDatabaseSync("ezpos-counts.db")), s, scope, started, disconnected)
      : null,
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

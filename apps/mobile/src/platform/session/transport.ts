import { isRunningInExpoGo } from "expo";
import { fetch } from "expo/fetch";
import { DeviceAccessDenied, type DeviceTransport } from "@ezpos/pos-core";
import { trustedClock } from "../allowances";
import { target } from "../target";
import { expo } from "../../../app.json";
import { customerConfig } from "../customer";
import { RateLimited } from "../syncThrottle";
import { stockShortage, type Shortage } from "../stockRefresh";

export const customer = customerConfig(expo);
export const server = () => customer?.api ??
  target(process.env.EXPO_PUBLIC_EZPOS_ORIGIN ?? "", __DEV__ || isRunningInExpoGo());
export const clock = trustedClock();
export class Unreachable extends Error {}

export class Rejected extends Error {
  readonly expired: boolean;
  constructor(message: string, expired = false, readonly shortage?: Shortage) {
    super(message);
    this.expired = expired;
  }
}
export async function request<T>(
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
    if ((path === "android/customer" || path === "android/hardware" || path === "baskets" || path === "stock" || path === "desk" || path === "office" || path === "trade") && response.status === 403)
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
        path === "android/pay" || path === "android/quote" ? stockShortage(error) : undefined,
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

export const transport: DeviceTransport = {
  get origin() {
    return server();
  },
  login: (body) => request("login", body),
  refresh: (body) => request("refresh", body),
  logout: (body) => request("logout", body),
};

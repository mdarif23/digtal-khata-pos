import { DeviceAccessDenied, InstalledSession } from "@ezpos/pos-core";
import { cashScope } from "../cash";
import { endHardwareSession } from "../register/hardware";
import { accessToken, vault } from "./vault";
import { clock, request, server, transport } from "./transport";

export const session = new InstalledSession(vault, transport, Date.now);
// Shared across readers. Never capture one shift for the lifetime of a register.
export const active = { scope: "", shift: 0 };

export async function signOut() {
  endHardwareSession();
  clock.reset();
  active.scope = "";
  active.shift = 0;
  const stored = await vault.read();
  if (!stored) return;
  if (stored.origin !== server()) return vault.replace(null);
  await session.logout();
}

export function registerCall(scope: string, hardwareReady: () => boolean) {
  return async <T>(path: string, body?: unknown): Promise<T> => {
    const stored = await vault.read();
    if (
      !stored ||
      stored.origin !== server() ||
      cashScope(server(), stored.snapshot) !== scope
    )
      throw new DeviceAccessDenied("Return to the original account.");
    if (!accessToken() || Date.now() - stored.checked >= 8 * 60_000)
      await session.refresh();
    // Secure storage and token refresh both yield. The original register can
    // lose foreground access while the request is being prepared.
    if (path === "hardware" && !hardwareReady()) throw new DeviceAccessDenied("Return to the original register.");
    return request<T>(
      path === "baskets" || path === "operations" || path === "stock" || path === "desk" || path === "office" || path === "trade" ? path : "android/" + path,
      body,
      accessToken(),
    );
  };
}

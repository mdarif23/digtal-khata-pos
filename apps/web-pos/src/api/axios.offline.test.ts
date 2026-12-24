import { http, HttpResponse } from "msw";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionStore } from "../auth/sessionStore.js";
import { persistTerminalBinding } from "../auth/terminalBinding.js";
import { server } from "../test/msw/server.js";
import { bootstrapSession, clearSession, getAccessToken, getBoundTerminalId } from "./axios.js";

const { bindOfflineSession, startWatchers } = vi.hoisted(() => ({
  bindOfflineSession: vi.fn(),
  startWatchers: vi.fn(),
}));
vi.mock("../features/pos/offline/catalog.js", () => ({ bindOfflineSession }));
vi.mock("../features/pos/offline/offlineStore.js", () => ({
  useOfflineStore: { getState: () => ({ startWatchers }) },
}));
vi.mock("../features/pos/stores/useCartStore.js", () => ({ restorePersistedCart: async () => undefined }));

afterEach(() => {
  clearSession();
  localStorage.clear();
  vi.restoreAllMocks();
});

it("restores the offline register and reauthenticates on reconnect before syncing", async () => {
  const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  localStorage.setItem("ezpos-offline-session", JSON.stringify({
    savedAt: new Date().toISOString(), user: { id: 7 }, businessId: 8,
    businessMode: "physical_only", locations: [], activeLocationId: 9,
    permissions: ["pos.view"], roleSlug: "cashier", roleName: "Cashier",
  }));
  persistTerminalBinding(7, 8, 10);
  await bootstrapSession();
  expect(bindOfflineSession).toHaveBeenCalledWith(7, 8);
  expect(startWatchers).toHaveBeenCalledOnce();
  expect(useSessionStore.getState()).toMatchObject({ businessId: 8, activeLocationId: 9 });
  expect(getBoundTerminalId()).toBe(10);
  expect(getAccessToken()).toBeNull();

  server.use(http.post("*/api/auth/refresh", () => HttpResponse.json({}, { status: 503 })));
  network.mockReturnValue(true);
  await expect(bootstrapSession()).rejects.toThrow("The server is still unavailable");
  expect(useSessionStore.getState().businessId).toBe(8);
  expect(getAccessToken()).toBeNull();

  server.use(
    http.post("*/api/auth/refresh", () => HttpResponse.json({ accessToken: "renewed-token" })),
    http.get("*/api/auth/me", () => HttpResponse.json({ user: { id: 7 }, businesses: [{ businessId: 8 }] })),
    http.get("*/api/accessible-locations", () => HttpResponse.json({ data: [{ id: 9, isDefault: true }] })),
  );
  await bootstrapSession();
  expect(getAccessToken()).toBe("renewed-token");
  expect(getBoundTerminalId()).toBe(10);
});
